import express from "express";
import {
  login,
  logout,
  refreshToken,
  forgotPassword,
  resetPassword,
  resendForgotPassword,
  changePassword,
  loginWithTwoFactor,
  requestTwoFactorEnable,
  confirmTwoFactorEnable,
  disableTwoFactor,
} from "../controllers/enterpriseAuthController";
import { validations } from "../../middlewares/validations/authValidation";
import { validations as userValidations } from "../../middlewares/validations/userValidation";
import { authenticate } from "../../middlewares/auth/authMiddleware";

const router = express.Router();

router.post("/login", validations.validateLoginRequest, login);
router.post(
  "/login/2fa",
  validations.validateTwoFactorLoginRequest,
  loginWithTwoFactor,
);
router.post(
  "/2fa/enable",
  authenticate(),
  requestTwoFactorEnable,
);
router.post(
  "/2fa/confirm",
  authenticate(),
  validations.validateTwoFactorCode,
  confirmTwoFactorEnable,
);
router.post(
  "/2fa/disable",
  authenticate(),
  validations.validateTwoFactorPassword,
  disableTwoFactor,
);
router.post("/refresh", validations.validateRefreshTokenRequest, refreshToken);
router.post("/logout", logout);
router.post(
  "/forgot-password",
  validations.validateForgotPasswordRequest,
  forgotPassword,
);
router.post(
  "/reset-password",
  validations.validateResetPasswordRequest,
  resetPassword,
);
router.post(
  "/forgot-password/resend",
  validations.validateForgotPasswordRequest,
  resendForgotPassword,
);
router.patch(
  "/change-password",
  authenticate(),
  userValidations.changePasswordValidation,
  changePassword,
);

export default router;
