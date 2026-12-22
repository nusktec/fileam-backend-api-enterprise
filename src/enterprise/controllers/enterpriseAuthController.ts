import { Request, Response } from "express";
import { IRequest } from "../../interfaces/CustomRequest";
import { getAuthUserId } from "../../utils/authHelpers";
import { matchedData } from "express-validator";
import { outJson } from "../../utils/renders";
import { HttpStatusCode } from "../../interfaces/system";
import {
  generateAccessToken,
  generateRefreshToken,
  saveRefreshToken,
  revokeRefreshToken,
  verifyTokenIgnoringExpiry,
  endSession,
  sessionInactivityCutoff,
} from "../../utils/jwt";
import { authService } from "../../mobile/services/authService";
import { userService } from "../../mobile/services/userService";
import { EmailVerificationService } from "../../services/emailVerificationService";
import { prisma } from "../../config/database";
import { generateConsultantOnboardingToken } from "../../utils/consultantOnboardingToken";
import type { Prisma } from "@prisma/client";
import {
  clientIp,
  deviceFromUserAgent,
  locationFromRequest,
} from "../features/utils";

const ENTERPRISE_FIRST_STEP = "company_creation";

async function getConsultantOnboardingTokenForUser(
  userId: string,
): Promise<string | null> {
  const session = await prisma.consultantOnboardingSession.findFirst({
    where: { userId } as Prisma.ConsultantOnboardingSessionWhereInput,
    orderBy: { updatedAt: "desc" },
  });
  return session ? generateConsultantOnboardingToken(session.id) : null;
}

/** Email one-time code types for two-factor authentication (stored in email_verifications). */
export const TWO_FACTOR_LOGIN_TYPE = "2fa_login";
export const TWO_FACTOR_ENABLE_TYPE = "2fa_enable";

/** True when the email has an unused code of this type that matches. */
async function checkTwoFactorCode(
  email: string,
  code: string,
  type: string,
): Promise<boolean> {
  const record = await prisma.emailVerification.findUnique({
    where: { email },
    select: { type: true },
  });
  if (!record || record.type !== type) return false;
  const result = await EmailVerificationService.verifyOtp(email, code);
  return result.success;
}

type LoginUser = NonNullable<
  Awaited<ReturnType<typeof authService.findUserByEmail>>
>;

/** Creates the refresh session and answers with tokens (shared by login and login/2fa). */
async function issueLoginSession(
  req: Request,
  res: Response,
  user: LoginUser,
): Promise<void> {
  const refreshToken = generateRefreshToken();
  const ua = req.headers["user-agent"];
  const ip = clientIp(req);
  const session = await saveRefreshToken(user.id, refreshToken, undefined, {
    userAgent: typeof ua === "string" ? ua : null,
    ipAddress: ip || null,
    device: deviceFromUserAgent(typeof ua === "string" ? ua : null),
    location: locationFromRequest(req),
  });
  const accessToken = generateAccessToken(user.id, session.id);

  const payload = authService.buildAuthUserPayload(user);
  const enterpriseComplete =
    (user as { enterpriseOnboardingComplete?: boolean })
      .enterpriseOnboardingComplete ?? false;
  const rawStep = (user as { enterpriseOnboardingStep?: string | null })
    .enterpriseOnboardingStep;
  const enterpriseStep = enterpriseComplete
    ? "complete"
    : (rawStep ?? ENTERPRISE_FIRST_STEP);

  const responseData: {
    accessToken: string;
    refreshToken: string;
    user: ReturnType<typeof authService.buildAuthUserPayload>;
    enterpriseOnboardingComplete: boolean;
    enterpriseOnboardingStep: string;
    onboardingToken?: string;
    consultantOnboardingToken?: string;
  } = {
    accessToken,
    refreshToken,
    user: payload,
    enterpriseOnboardingComplete: enterpriseComplete,
    enterpriseOnboardingStep: enterpriseStep,
  };
  if (!enterpriseComplete) {
    const consultantToken = await getConsultantOnboardingTokenForUser(
      user.id,
    );
    if (consultantToken)
      responseData.consultantOnboardingToken = consultantToken;
  }

  res
    .status(HttpStatusCode.OK)
    .json(outJson(true, "Login successful", responseData));
}

export const login = async (req: Request, res: Response): Promise<void> => {
  const data = matchedData(req, { locations: ["body"] }) as {
    email: string;
    password: string;
  };

  try {
    const user = await authService.findUserByEmail(data.email);
    if (!user) {
      res
        .status(HttpStatusCode.UNAUTHORIZED)
        .json(outJson(false, "Invalid email or password", null));
      return;
    }

    const isMatch = await authService.validatePassword(
      data.password,
      user.password,
    );
    if (!isMatch) {
      res
        .status(HttpStatusCode.UNAUTHORIZED)
        .json(outJson(false, "Invalid email or password", null));
      return;
    }

    if (!user.verified) {
      res
        .status(HttpStatusCode.FORBIDDEN)
        .json(outJson(false, "Kindly verify your email address", null));
      return;
    }

    if (user.twoFactorEnabled) {
      const sent = await EmailVerificationService.generateAndSendOtp(
        user.email,
        user.firstName,
        TWO_FACTOR_LOGIN_TYPE,
      );
      if (!sent.success) {
        res
          .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
          .json(outJson(false, "Failed to send verification code", null));
        return;
      }
      res.status(HttpStatusCode.OK).json(
        outJson(true, "Verification code sent", {
          twoFactorRequired: true,
          expiresIn: "10 minutes",
        }),
      );
      return;
    }

    await issueLoginSession(req, res, user);
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};

const LOGOUT_TIMEOUT_MS = 2500;

/**
 * POST /enterprise/auth/logout — ends the caller's session on the server.
 * Always answers 200: an expired, malformed, or unknown token is already a
 * dead session, and the client clears local storage regardless. Server work
 * is capped so the request never hangs.
 */
export const logout = async (req: Request, res: Response): Promise<void> => {
  const work = async () => {
    const bearer = req.header("Authorization")?.replace("Bearer ", "").trim();
    if (!bearer) return;
    let decoded;
    try {
      decoded = verifyTokenIgnoringExpiry(bearer);
    } catch {
      return;
    }
    if (!decoded?.userId || (decoded.type && decoded.type !== "access")) return;
    if (decoded.sid) {
      await endSession(decoded.userId, decoded.sid);
    }
    const refresh = req.body?.refreshToken;
    if (typeof refresh === "string" && refresh.trim()) {
      await revokeRefreshToken(refresh.trim(), decoded.userId);
    }
  };

  try {
    await Promise.race([
      work(),
      new Promise<void>((resolve) => setTimeout(resolve, LOGOUT_TIMEOUT_MS)),
    ]);
  } catch {
    /* session is dead either way */
  }
  res
    .status(HttpStatusCode.OK)
    .json(outJson(true, "Logged out successfully", null));
};

export const refreshToken = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const data = matchedData(req, { locations: ["body"] }) as {
    refreshToken: string;
  };
  const token = data.refreshToken;

  try {
    const tokenRecord = await authService.findValidRefreshToken(token);

    if (!tokenRecord?.user) {
      res
        .status(HttpStatusCode.UNAUTHORIZED)
        .json(outJson(false, "Invalid or expired refresh token", null));
      return;
    }

    if (!tokenRecord.user.verified) {
      res
        .status(HttpStatusCode.FORBIDDEN)
        .json(outJson(false, "User account is not verified", null));
      return;
    }

    const lastSeen = tokenRecord.lastActiveAt ?? tokenRecord.createdAt;
    if (lastSeen < sessionInactivityCutoff()) {
      await revokeRefreshToken(token, tokenRecord.user.id);
      res
        .status(HttpStatusCode.UNAUTHORIZED)
        .json(
          outJson(false, "Session expired after 30 days of inactivity. Please log in again.", null),
        );
      return;
    }

    const newRefreshToken = generateRefreshToken();
    await revokeRefreshToken(token, tokenRecord.user.id);
    const ua = req.headers["user-agent"];
    const ip = clientIp(req);
    const session = await saveRefreshToken(
      tokenRecord.user.id,
      newRefreshToken,
      undefined,
      {
        userAgent: typeof ua === "string" ? ua : null,
        ipAddress: ip || null,
        device: deviceFromUserAgent(typeof ua === "string" ? ua : null),
        location: locationFromRequest(req),
      },
    );
    const newAccessToken = generateAccessToken(
      tokenRecord.user.id,
      session.id,
    );

    const userPayload = authService.buildAuthUserPayload(tokenRecord.user);
    const u = tokenRecord.user as {
      enterpriseOnboardingComplete?: boolean;
      enterpriseOnboardingStep?: string | null;
    };
    const entComplete = u.enterpriseOnboardingComplete ?? false;
    const rawStep = u.enterpriseOnboardingStep;
    const entStep = entComplete
      ? "complete"
      : (rawStep ?? ENTERPRISE_FIRST_STEP);
    const responseData: {
      accessToken: string;
      refreshToken: string;
      user: ReturnType<typeof authService.buildAuthUserPayload>;
      enterpriseOnboardingComplete: boolean;
      enterpriseOnboardingStep: string;
      onboardingToken?: string;
      consultantOnboardingToken?: string;
    } = {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      user: userPayload,
      enterpriseOnboardingComplete: entComplete,
      enterpriseOnboardingStep: entStep,
    };
    if (!entComplete) {
      const consultantToken = await getConsultantOnboardingTokenForUser(
        tokenRecord.user.id,
      );
      if (consultantToken)
        responseData.consultantOnboardingToken = consultantToken;
    }
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Token refreshed", responseData));
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};

export const forgotPassword = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const data = matchedData(req, { locations: ["body"] }) as { email: string };
    const { email } = data;

    const genericResetMsg =
      "If an account exists for this email, we have sent a reset code";
    const user = await authService.findUserByEmail(email);
    if (!user) {
      res.status(HttpStatusCode.OK).json(
        outJson(true, genericResetMsg, {
          message: genericResetMsg,
          expiresIn: "10 minutes",
        }),
      );
      return;
    }

    const result = await EmailVerificationService.generateAndSendPasswordReset(
      email,
      user.firstName,
    );

    if (result.success) {
      res.status(HttpStatusCode.OK).json(
        outJson(true, genericResetMsg, {
          message: genericResetMsg,
          expiresIn: "10 minutes",
        }),
      );
    } else {
      res
        .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
        .json(
          outJson(false, result.message ?? "Failed to send reset code", null),
        );
    }
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};

export const resendForgotPassword = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const data = matchedData(req, { locations: ["body"] }) as { email: string };
    const { email } = data;

    const user = await authService.findUserByEmail(email);
    if (!user) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "User with this email does not exist", null));
      return;
    }

    const result = await EmailVerificationService.generateAndSendPasswordReset(
      email,
      user.firstName,
    );

    if (result.success) {
      res.status(HttpStatusCode.OK).json(
        outJson(true, "Password reset code resent to your email.", {
          message: "Check your email for the reset code",
          expiresIn: "10 minutes",
        }),
      );
    } else {
      res
        .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
        .json(
          outJson(false, result.message ?? "Failed to resend reset code", null),
        );
    }
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};

export const resetPassword = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const data = matchedData(req, { locations: ["body"] }) as {
      email: string;
      code: string;
      newPassword: string;
    };
    const { email, code, newPassword } = data;

    const user = await authService.findUserByEmail(email);
    if (!user) {
      res
        .status(HttpStatusCode.BAD_REQUEST)
        .json(outJson(false, "Invalid or expired reset code.", null));
      return;
    }

    const result = await EmailVerificationService.verifyPasswordResetCode(
      email,
      code,
    );
    if (!result.success) {
      res
        .status(HttpStatusCode.BAD_REQUEST)
        .json(outJson(false, result.message, null));
      return;
    }

    await authService.updatePasswordByEmail(email, newPassword);

    res
      .status(HttpStatusCode.OK)
      .json(
        outJson(
          true,
          "Password reset successfully. You can now log in with your new password.",
          null,
        ),
      );
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};

export const changePassword = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const data = matchedData(req, { locations: ["body"] }) as {
      currentPassword: string;
      newPassword: string;
    };
    const result = await userService.changePassword(
      userId,
      data.currentPassword,
      data.newPassword,
    );
    if (!result.success) {
      res
        .status(HttpStatusCode.BAD_REQUEST)
        .json(outJson(false, result.message, null));
      return;
    }
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Password changed successfully", null));
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};

/**
 * POST /enterprise/auth/login/2fa — second step when two-factor is on.
 * Re-checks the password, then the emailed code, then issues the session.
 */
export const loginWithTwoFactor = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { email, password, code } = matchedData(req, {
      locations: ["body"],
    }) as { email: string; password: string; code: string };

    const user = await authService.findUserByEmail(email);
    const passwordOk =
      !!user && (await authService.validatePassword(password, user.password));
    if (!user || !passwordOk || !user.verified || !user.twoFactorEnabled) {
      res
        .status(HttpStatusCode.UNAUTHORIZED)
        .json(outJson(false, "Invalid email, password, or code", null));
      return;
    }

    const codeOk = await checkTwoFactorCode(
      user.email,
      code,
      TWO_FACTOR_LOGIN_TYPE,
    );
    if (!codeOk) {
      res
        .status(HttpStatusCode.UNAUTHORIZED)
        .json(outJson(false, "Invalid or expired verification code", null));
      return;
    }

    await issueLoginSession(req, res, user);
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};

/** POST /enterprise/auth/2fa/enable — emails a code to confirm turning two-factor on. */
export const requestTwoFactorEnable = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: getAuthUserId(req) },
      select: { email: true, firstName: true, twoFactorEnabled: true },
    });
    if (!user) {
      res.status(HttpStatusCode.NOT_FOUND).json(outJson(false, "User not found", null));
      return;
    }
    if (user.twoFactorEnabled) {
      res
        .status(HttpStatusCode.BAD_REQUEST)
        .json(outJson(false, "Two-factor authentication is already enabled", null));
      return;
    }
    const sent = await EmailVerificationService.generateAndSendOtp(
      user.email,
      user.firstName,
      TWO_FACTOR_ENABLE_TYPE,
    );
    if (!sent.success) {
      res
        .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
        .json(outJson(false, "Failed to send verification code", null));
      return;
    }
    res.status(HttpStatusCode.OK).json(
      outJson(true, "Verification code sent to your email", { expiresIn: "10 minutes" }),
    );
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};

/** POST /enterprise/auth/2fa/confirm — { code } turns two-factor on. */
export const confirmTwoFactorEnable = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const { code } = matchedData(req, { locations: ["body"] }) as { code: string };
    const user = await prisma.user.findUnique({
      where: { id: getAuthUserId(req) },
      select: { email: true, twoFactorEnabled: true },
    });
    if (!user) {
      res.status(HttpStatusCode.NOT_FOUND).json(outJson(false, "User not found", null));
      return;
    }
    if (user.twoFactorEnabled) {
      res
        .status(HttpStatusCode.BAD_REQUEST)
        .json(outJson(false, "Two-factor authentication is already enabled", null));
      return;
    }
    const ok = await checkTwoFactorCode(user.email, code, TWO_FACTOR_ENABLE_TYPE);
    if (!ok) {
      res
        .status(HttpStatusCode.UNAUTHORIZED)
        .json(outJson(false, "Invalid or expired verification code", null));
      return;
    }
    await prisma.user.update({
      where: { id: getAuthUserId(req) },
      data: { twoFactorEnabled: true },
    });
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Two-factor authentication enabled", { twoFactorEnabled: true }));
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};

/** POST /enterprise/auth/2fa/disable — { password } turns two-factor off. */
export const disableTwoFactor = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const { password } = matchedData(req, { locations: ["body"] }) as {
      password: string;
    };
    const user = await prisma.user.findUnique({
      where: { id: getAuthUserId(req) },
      select: { password: true, twoFactorEnabled: true },
    });
    if (!user) {
      res.status(HttpStatusCode.NOT_FOUND).json(outJson(false, "User not found", null));
      return;
    }
    const passwordOk = await authService.validatePassword(password, user.password);
    if (!passwordOk) {
      res
        .status(HttpStatusCode.UNAUTHORIZED)
        .json(outJson(false, "Password is incorrect", null));
      return;
    }
    await prisma.user.update({
      where: { id: getAuthUserId(req) },
      data: { twoFactorEnabled: false },
    });
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Two-factor authentication disabled", { twoFactorEnabled: false }));
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Server error", null));
  }
};
