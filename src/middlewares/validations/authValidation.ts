import { check } from "express-validator";
import { handleValidation } from "../errorHandler";
import {
  hasEmailPlusAlias,
  PLUS_ALIAS_EMAIL_MESSAGE,
} from "../../utils/emailPolicy";

function rejectPlusAliasEmail(field = "email") {
  return check(field).custom((value) => {
    if (value == null || value === "") return true;
    if (typeof value !== "string") return true;
    if (hasEmailPlusAlias(value)) {
      throw new Error(PLUS_ALIAS_EMAIL_MESSAGE);
    }
    return true;
  });
}

const validateTwoFactorLoginRequest = [
  check("email").trim().isEmail().withMessage("Enter a valid email"),
  check("password")
    .isLength({ min: 6 })
    .withMessage("Password must be at least 6 characters long"),
  check("code")
    .trim()
    .isLength({ min: 4, max: 10 })
    .withMessage("Enter the verification code"),
  handleValidation,
];

const validateTwoFactorCode = [
  check("code")
    .trim()
    .isLength({ min: 4, max: 10 })
    .withMessage("Enter the verification code"),
  handleValidation,
];

const validateTwoFactorPassword = [
  check("password").isString().notEmpty().withMessage("Password is required"),
  handleValidation,
];

const validateLoginRequest = [
  check("email").trim().isEmail().withMessage("Enter a valid email"),
  check("password")
    .isLength({ min: 6 })
    .withMessage("Password must be at least 6 characters long"),
  handleValidation,
];

const validateEmailVerificationRequest = [
  check("email").trim().isEmail().withMessage("Enter a valid email"),
  handleValidation,
];

const validateEmailVerificationOTPRequest = [
  check("email").trim().isEmail().withMessage("Enter a valid email"),
  check("code")
    .notEmpty()
    .withMessage("Verification code must be present")
    .bail()
    .isNumeric()
    .withMessage("Verification code is required")
    .isLength({ min: 5, max: 6 })
    .withMessage("Verification code must be 6 digits long"),
  handleValidation,
];

const registerUserValidation = [
  check("email")
    .trim()
    .isEmail()
    .withMessage("Enter a valid email")
    .bail(),
  rejectPlusAliasEmail("email"),
  check("firstName")
    .trim()
    .isString()
    .isLength({ min: 2 })
    .withMessage("First name must be at least 2 characters long"),
  check("lastName")
    .trim()
    .isString()
    .isLength({ min: 2 })
    .withMessage("Last name must be at least 2 characters long"),
  check("password")
    .isLength({ min: 6 })
    .withMessage("Password must be at least 6 characters long"),
  check("isVerified")
    .optional()
    .isBoolean()
    .withMessage("isVerified must be a boolean"),
  check("organizationName")
    .optional()
    .isString()
    .withMessage("Organization name must be a string"),
  check("organizationAddress")
    .optional()
    .isString()
    .withMessage("Organization address must be a string"),
  check("logo").optional().isString().withMessage("Logo must be a string"),
  handleValidation,
];

const validateRefreshTokenRequest = [
  check("refreshToken")
    .notEmpty()
    .withMessage("Refresh token is required")
    .isString()
    .withMessage("Refresh token must be a string"),
  handleValidation,
];

const validateLogoutRequest = [
  check("refreshToken")
    .notEmpty()
    .withMessage("Refresh token is required")
    .isString()
    .withMessage("Refresh token must be a string"),
  handleValidation,
];

const validateForgotPasswordRequest = [
  check("email").trim().isEmail().withMessage("Enter a valid email"),
  handleValidation,
];

const validateResetPasswordRequest = [
  check("email").trim().isEmail().withMessage("Enter a valid email"),
  check("code")
    .notEmpty()
    .withMessage("Reset code is required")
    .bail()
    .isLength({ min: 5, max: 6 })
    .withMessage("Code must be 5–6 characters"),
  check("newPassword")
    .isLength({ min: 6 })
    .withMessage("New password must be at least 6 characters long"),
  handleValidation,
];

/** Public web: request account deletion by email (no auth). */
const validatePublicAccountDeletionRequest = [
  check("email")
    .trim()
    .notEmpty()
    .withMessage("Email is required")
    .bail()
    .isEmail()
    .withMessage("Enter a valid email"),
  handleValidation,
];

export const validations = {
  validateLoginRequest,
  validateTwoFactorLoginRequest,
  validateTwoFactorCode,
  validateTwoFactorPassword,
  validateEmailVerificationRequest,
  validateEmailVerificationOTPRequest,
  registerUserValidation,
  validateRefreshTokenRequest,
  validateLogoutRequest,
  validateForgotPasswordRequest,
  validateResetPasswordRequest,
  validatePublicAccountDeletionRequest,
};
