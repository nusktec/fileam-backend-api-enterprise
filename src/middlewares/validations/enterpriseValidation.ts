import { check, param, query } from "express-validator";
import { handleValidation } from "../errorHandler";
import {
  COMMENT_ATTACHMENT_TYPES,
  FLAGGED_STATUS,
  FLAGGED_TAGS,
} from "../../constants/flaggedTransactions";
import { filingTaxTypeService } from "../../enterprise/services/filingTaxTypeService";

// ---- Company & Invitation (top-level protected routes) ----
const validateCreateCompany = [
  check("name")
    .trim()
    .notEmpty()
    .withMessage("Company name is required")
    .isString()
    .withMessage("name must be a string"),
  handleValidation,
];

const validateCreateInvitation = [
  check("invitedEmail")
    .trim()
    .notEmpty()
    .withMessage("invitedEmail is required")
    .bail()
    .isEmail()
    .withMessage("invitedEmail must be a valid email"),
  check("companyId")
    .optional()
    .trim()
    .isUUID()
    .withMessage("companyId must be a valid UUID"),
  check("invitedBusinessName").optional().trim().isString(),
  check("expiresInHours").optional().isInt({ min: 1, max: 720 }).withMessage("expiresInHours must be between 1 and 720"),
  check("invitedContactName").optional().trim().isString(),
  check("invitedRcNumber").optional().trim().isString(),
  check("invitedPhone").optional().trim().isString(),
  check("stateOfOperation").optional().trim().isString(),
  check("taxTypesManaged")
    .optional()
    .custom((v) => {
      if (Array.isArray(v)) return v.every((s) => typeof s === "string");
      if (typeof v === "string") return true;
      return false;
    })
    .withMessage("taxTypesManaged must be an array of strings (e.g. VAT, PAYE, CIT, WHT) or a string"),
  handleValidation,
];

// ---- Params (for routes under /clients/:clientId and with :documentId / :invoiceId) ----
const validateCompanyIdParam = [
  param("companyId").isUUID().withMessage("Company ID must be a valid UUID"),
  handleValidation,
];

const validateClientIdParam = [
  param("clientId").isUUID().withMessage("Client ID must be a valid UUID"),
  handleValidation,
];

const validateFilingIdParam = [
  param("filingId").isUUID().withMessage("Filing ID must be a valid UUID"),
  handleValidation,
];

const validateDocumentIdParam = [
  param("documentId").isUUID().withMessage("Document ID must be a valid UUID"),
  handleValidation,
];

const validateFileIdParam = [
  param("fileId").isUUID().withMessage("File ID must be a valid UUID"),
  handleValidation,
];

const validateInvoiceIdParam = [
  param("invoiceId").isUUID().withMessage("Invoice ID must be a valid UUID"),
  handleValidation,
];

const validateInvitationIdParam = [
  param("id").isUUID().withMessage("Invitation ID must be a valid UUID"),
  handleValidation,
];

const validateSendClientRequest = [
  check("requestedUserId")
    .trim()
    .notEmpty()
    .withMessage("requestedUserId is required")
    .bail()
    .isUUID()
    .withMessage("requestedUserId must be a valid UUID"),
  handleValidation,
];

// ---- Business Profile ----
const validateUpdateBusinessProfile = [
  check("companyName").optional().trim().isString(),
  check("businessType").optional().trim().isString(),
  check("industry").optional().trim().isString(),
  check("tin").optional().trim().isString(),
  check("businessAddress").optional().trim().isString(),
  check("phoneNumber").optional().trim().isString(),
  check("emailAddress").optional().trim().isEmail().withMessage("emailAddress must be a valid email"),
  check("website").optional().trim().isString(),
  check("logo")
    .optional()
    .trim()
    .isString()
    .withMessage("logo must be a valid URL string"),
  check("registrationDate")
    .optional()
    .trim()
    .isISO8601()
    .withMessage("registrationDate must be a valid ISO date"),
  handleValidation,
];

const validateClientBusinessProfile = [
  check("businessName").optional().trim().notEmpty(),
  check("rcNumber").optional().trim().isString(),
  check("tin").optional().trim().isString(),
  check("industry").optional().trim().isString(),
  check("turnoverBand").optional().trim().isString(),
  check("vatStatus").optional().trim().isString(),
  handleValidation,
];

const validateClientContact = [
  check("address").optional().trim().isString(),
  check("city").optional().trim().isString(),
  check("email").optional().trim().isEmail(),
  check("phone").optional().trim().isString(),
  check("website").optional().trim().isString(),
  handleValidation,
];

const validateCreateFiling = [
  check("taxType")
    .trim()
    .notEmpty()
    .withMessage("taxType is required")
    .custom(async (value: string) => {
      const ok = await filingTaxTypeService.isActiveCode(value);
      if (!ok) {
        throw new Error(
          "taxType must be an active type; use GET .../filings/tax-types",
        );
      }
      return true;
    }),
  check("periodYear").isInt({ min: 2020, max: 2030 }).withMessage("periodYear must be valid"),
  check("periodMonth").isInt({ min: 1, max: 12 }).withMessage("periodMonth must be 1-12"),
  check("amount").isFloat({ min: 0 }).withMessage("amount must be non-negative"),
  check("paymentStatus").optional().isIn(["paid", "not_paid"]),
  check("dueDate").optional().isISO8601(),
  check("receiptUrl").optional().trim().isString(),
  check("documentUrl").optional().trim().isString(),
  check("evidenceVaultId").optional().trim().isString(),
  check("stateOfOperation").optional().trim().isString(),
  check("vatRegistrationNumber").optional().trim().isString(),
  handleValidation,
];

const validateUpdateFilingTaxTypes = [
  check("options").isArray({ min: 1 }).withMessage("options must be a non-empty array"),
  check("options.*.id").isUUID().withMessage("Each option needs a valid id"),
  check("options.*.label").optional().trim().notEmpty(),
  check("options.*.sortOrder").optional().isInt(),
  check("options.*.isActive").optional().isBoolean(),
  handleValidation,
];

/** Same body as create filing for VAT only (no taxType). */
const validateSubmitVatFiling = [
  check("periodYear").isInt({ min: 2020, max: 2030 }).withMessage("periodYear must be valid"),
  check("periodMonth").isInt({ min: 1, max: 12 }).withMessage("periodMonth must be 1-12"),
  check("amount").isFloat({ min: 0 }).withMessage("amount must be non-negative"),
  check("paymentStatus").optional().isIn(["paid", "not_paid"]),
  check("dueDate").optional().isISO8601(),
  check("receiptUrl").optional().trim().isString(),
  check("documentUrl").optional().trim().isString(),
  check("evidenceVaultId").optional().trim().isString(),
  check("stateOfOperation").optional().trim().isString(),
  check("vatRegistrationNumber").optional().trim().isString(),
  handleValidation,
];

const validateTaxConfiguration = [
  check("vat").optional().isBoolean(),
  check("paye").optional().isBoolean(),
  check("wht").optional().isBoolean(),
  check("cit").optional().isBoolean(),
  check("pit").optional().isBoolean(),
  check("stampDuties").optional().isBoolean(),
  handleValidation,
];

const validateTransactionComment = [
  check("text")
    .optional({ nullable: true })
    .isString()
    .withMessage("text must be a string")
    .bail()
    .trim()
    .isLength({ max: 2000 })
    .withMessage("text must be at most 2000 characters"),
  check("text").custom((_value, { req }) => {
    const body = req.body as { text?: unknown; attachmentUrl?: unknown };
    const hasText = typeof body.text === "string" && body.text.trim().length > 0;
    const hasFile =
      typeof body.attachmentUrl === "string" && body.attachmentUrl.trim().length > 0;
    if (!hasText && !hasFile) {
      throw new Error("text is required when there is no attachment");
    }
    return true;
  }),
  check("attachmentUrl")
    .optional({ nullable: true })
    .isString()
    .bail()
    .isURL({ protocols: ["https"], require_protocol: true })
    .withMessage("attachmentUrl must be an https link")
    .bail()
    .isLength({ max: 2000 })
    .withMessage("attachmentUrl is too long"),
  check("attachmentName")
    .optional({ nullable: true })
    .isString()
    .trim()
    .isLength({ max: 255 })
    .withMessage("attachmentName must be at most 255 characters"),
  check("attachmentType")
    .optional({ nullable: true })
    .custom((v) => {
      if (v === null || v === undefined || v === "") return true;
      return (COMMENT_ATTACHMENT_TYPES as readonly string[]).includes(String(v));
    })
    .withMessage("attachmentType must be an image, PDF or Office file type"),
  handleValidation,
];

const validateTransactionCommentStatus = [
  check("status")
    .isIn(["open", "resolved"])
    .withMessage("status must be open or resolved"),
  handleValidation,
];

const validateTransactionCommentIdParam = [
  param("commentId").notEmpty().withMessage("commentId is required"),
  handleValidation,
];

const validateTransactionReviewUpdate = [
  check("status")
    .isIn(["reviewed"])
    .withMessage("status must be reviewed"),
  check("note")
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 500 })
    .withMessage("note must be at most 500 characters"),
  handleValidation,
];

const validateFlaggedTransactionsQuery = [
  query("status")
    .optional()
    .isIn(["open", "awaiting_client", "resolved"])
    .withMessage("status must be open, awaiting_client or resolved"),
  query("tag")
    .optional()
    .isIn([...FLAGGED_TAGS])
    .withMessage("tag must be one of the listed reasons"),
  query("clientId").optional().isUUID().withMessage("clientId must be a valid UUID"),
  query("q").optional().isString().isLength({ max: 200 }),
  query("page").optional().isInt({ min: 1 }).withMessage("page must be 1 or more"),
  query("limit")
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage("limit must be between 1 and 100"),
  handleValidation,
];

const validateFlaggedTransactionIdParam = [
  param("id").isUUID().withMessage("Flagged transaction ID must be a valid UUID"),
  handleValidation,
];

const validateFlaggedTransactionUpdate = [
  check("status")
    .optional()
    .isIn([FLAGGED_STATUS.OPEN, FLAGGED_STATUS.RESOLVED, FLAGGED_STATUS.AWAITING_CLIENT])
    .withMessage("status must be open or resolved"),
  check("resolutionNote")
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 500 })
    .withMessage("resolutionNote must be at most 500 characters"),
  check("read").optional().isBoolean().withMessage("read must be true or false"),
  handleValidation,
];

const validateUpgradeSubscription = [
  check("plan")
    .optional()
    .trim()
    .isString()
    .withMessage("plan must be a string"),
  handleValidation,
];

// ---- Tax / VAT ----
const validateCalculateVat = [
  check("vatType").trim().notEmpty().withMessage("vatType is required"),
  check("vatPeriod").trim().notEmpty().withMessage("vatPeriod is required"),
  check("startDate")
    .isISO8601()
    .withMessage("startDate must be a valid ISO date"),
  check("endDate").isISO8601().withMessage("endDate must be a valid ISO date"),
  check("salesAmountExclVat")
    .optional()
    .isFloat({ min: 0 })
    .withMessage("salesAmountExclVat must be a non-negative number"),
  check("purchaseAmountExclVat")
    .optional()
    .isFloat({ min: 0 })
    .withMessage("purchaseAmountExclVat must be a non-negative number"),
  check("vatRate")
    .optional()
    .isFloat({ min: 0, max: 100 })
    .withMessage("vatRate must be between 0 and 100"),
  handleValidation,
];

const validateSubmitVatReturn = [
  check("computationId")
    .notEmpty()
    .withMessage("computationId is required")
    .bail()
    .isUUID()
    .withMessage("computationId must be a valid UUID"),
  handleValidation,
];

// ---- Financials ----
const validateAddTransaction = [
  check("description").trim().notEmpty().withMessage("description is required"),
  check("date")
    .optional()
    .isISO8601()
    .withMessage("date must be a valid ISO date"),
  check("amount").optional().isFloat().withMessage("amount must be a number"),
  check("status").optional().trim().isString(),
  check("type").optional().trim().isString(),
  check("category").optional().trim().isString(),
  check("supplierName").optional().trim().isString(),
  check("supplierId").optional().trim().isString(),
  check("customerName").optional().trim().isString(),
  check("customerId").optional().trim().isString(),
  check("Supplier_name").optional().trim().isString(),
  check("Supplier_Id").optional().trim().isString(),
  check("Customer_name").optional().trim().isString(),
  check("Customer_id").optional().trim().isString(),
  handleValidation,
];

const validateUploadFinancialDocument = [
  check("documentType")
    .trim()
    .notEmpty()
    .withMessage("documentType is required"),
  check("description").optional().trim().isString(),
  check("documentDate")
    .optional()
    .isISO8601()
    .withMessage("documentDate must be a valid ISO date"),
  check("amount").optional().isFloat().withMessage("amount must be a number"),
  check("currency").optional().trim().isString(),
  check("fileUrl").optional().trim().isString().withMessage("fileUrl must be a string (URL from media upload)"),
  check("invoiceId")
    .optional()
    .isUUID()
    .withMessage("invoiceId must be a valid UUID when provided"),
  check("vendor").optional().trim().isString(),
  check("vendorTin").optional().trim().isString(),
  check("invoiceNumber").optional().trim().isString(),
  check("vatAmount").optional().isFloat(),
  check("subTotalExclVat").optional().isFloat(),
  handleValidation,
];

const validateCreateInvoice = [
  check("clientName").trim().notEmpty().withMessage("clientName is required"),
  check("clientAddress")
    .trim()
    .notEmpty()
    .withMessage("clientAddress is required"),
  check("clientEmail")
    .trim()
    .notEmpty()
    .isEmail()
    .withMessage("clientEmail must be a valid email"),
  check("dateIssued")
    .optional()
    .isISO8601()
    .withMessage("dateIssued must be a valid ISO date"),
  check("dueDate")
    .optional()
    .isISO8601()
    .withMessage("dueDate must be a valid ISO date"),
  check("totalAmount")
    .optional()
    .isFloat()
    .withMessage("totalAmount must be a number"),
  check("notes").optional().trim().isString(),
  check("lineItems").optional().isArray(),
  check("lineItems.*.description").optional().trim().isString(),
  check("lineItems.*.quantity").optional().isInt({ min: 0 }),
  check("lineItems.*.unitPrice").optional().isFloat({ min: 0 }),
  check("lineItems.*.total").optional().isFloat({ min: 0 }),
  check("financialDocumentId")
    .optional()
    .isUUID()
    .withMessage("financialDocumentId must be a valid UUID when provided"),
  handleValidation,
];

const validateUpdateInvoice = [
  check("clientName").optional().trim().notEmpty(),
  check("clientAddress").optional().trim().isString(),
  check("clientEmail").optional().trim().isEmail(),
  check("dateIssued").optional().isISO8601(),
  check("dueDate").optional().isISO8601(),
  check("notes").optional().trim().isString(),
  check("lineItems").optional().isArray(),
  check("lineItems.*.description").optional().trim().isString(),
  check("lineItems.*.quantity").optional().isInt({ min: 0 }),
  check("lineItems.*.unitPrice").optional().isFloat({ min: 0 }),
  check("lineItems.*.total").optional().isFloat({ min: 0 }),
  check("financialDocumentId")
    .optional({ values: "null" })
    .isUUID()
    .withMessage("financialDocumentId must be a valid UUID or null"),
  handleValidation,
];

// ---- Evidence Vault ----
const validateUploadEvidenceDocument = [
  check("documentName")
    .trim()
    .notEmpty()
    .withMessage("documentName is required"),
  check("category").trim().notEmpty().withMessage("category is required"),
  check("documentDate")
    .optional()
    .isISO8601()
    .withMessage("documentDate must be a valid ISO date"),
  check("description").optional().trim().isString(),
  check("fileUrl").optional().trim().isString().withMessage("fileUrl must be a string (URL from media upload)"),
  check("fileSizeKb").optional().isFloat({ min: 0 }),
  check("uploaderId").optional().trim().isString(),
  handleValidation,
];

const validateConvertToInvoice = [
  check("clientName").trim().notEmpty().withMessage("clientName is required"),
  check("clientAddress").trim().notEmpty().withMessage("clientAddress is required"),
  check("clientEmail").trim().notEmpty().isEmail().withMessage("clientEmail must be valid"),
  check("totalAmount").isFloat({ min: 0 }).withMessage("totalAmount must be non-negative"),
  handleValidation,
];

const validateUpdateDocumentDetails = [
  check("documentName").optional().trim().notEmpty(),
  check("category").optional().trim().isString(),
  check("documentDate").optional().isISO8601(),
  check("description").optional().trim().isString(),
  handleValidation,
];

const validateApproveDocument = [
  check("approverId").trim().notEmpty().withMessage("approverId is required"),
  check("notes").optional().trim().isString(),
  handleValidation,
];

const validateRejectDocument = [
  check("notes").optional().trim().isString(),
  handleValidation,
];

const validateTeamMemberIdParam = [
  param("id").isUUID().withMessage("Team member ID must be a valid UUID"),
  handleValidation,
];

const validateUpdateTeamMemberRole = [
  check("role")
    .isIn(["admin", "consultant"])
    .withMessage("role must be admin or consultant"),
  handleValidation,
];

const validateInviteTeamMember = [
  check("name")
    .trim()
    .notEmpty()
    .withMessage("name is required")
    .isLength({ min: 2 })
    .withMessage("name must be at least 2 characters"),
  check("email")
    .trim()
    .notEmpty()
    .withMessage("email is required")
    .isEmail()
    .withMessage("email must be valid"),
  check("role")
    .isIn(["admin", "consultant"])
    .withMessage("role must be admin or consultant"),
  handleValidation,
];

const validateUpdateConsultantBusiness = [
  check("firmName").optional().trim().isString(),
  check("businessStructure").optional().trim().isString(),
  check("registrationType").optional().trim().isString(),
  check("rcNumber").optional().trim().isString(),
  check("yearOfIncorporation").optional().isInt({ min: 1900, max: 2100 }),
  check("countryOfRegistration").optional().trim().isString(),
  check("tin")
    .optional({ nullable: true })
    .custom((v) => {
      if (v === null || v === "") return true;
      if (typeof v !== "string" || !/^[0-9-]{4,20}$/.test(v.trim())) {
        throw new Error("tin must contain only digits and dashes, e.g. 12345678-0001");
      }
      return true;
    }),
  check("address")
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 255 })
    .withMessage("address must be at most 255 characters"),
  check("city")
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 100 })
    .withMessage("city must be at most 100 characters"),
  check("state")
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 100 })
    .withMessage("state must be a Nigerian state name"),
  check("phoneNumber")
    .optional({ nullable: true })
    .custom((v) => {
      if (v === null || v === "") return true;
      if (typeof v !== "string") throw new Error("phoneNumber must be a string");
      if (!/^\+\d{8,15}$/.test(v)) {
        throw new Error("phoneNumber must start with + and have 8 to 15 digits");
      }
      if (v.startsWith("+234") && !/^\+234\d{10}$/.test(v)) {
        throw new Error("Nigerian phoneNumber must be +234 followed by exactly 10 digits");
      }
      return true;
    }),
  handleValidation,
];

const validateAcceptTeamInvitation = [
  check("code").trim().notEmpty().withMessage("code is required"),
  check("password")
    .isLength({ min: 6 })
    .withMessage("password must be at least 6 characters"),
  handleValidation,
];

const validateSignDocument = [
  check("signedBy").trim().notEmpty().withMessage("signedBy is required"),
  check("signerEmail")
    .trim()
    .notEmpty()
    .isEmail()
    .withMessage("signerEmail must be a valid email"),
  check("ipAddress").optional().trim().isString(),
  check("signatureMethod").optional().trim().isString(),
  check("documentHash").optional().trim().isString(),
  check("signatureData").optional().isString(),
  handleValidation,
];

export const enterpriseValidations = {
  validateCreateCompany,
  validateCreateInvitation,
  validateSendClientRequest,
  validateCompanyIdParam,
  validateClientIdParam,
  validateDocumentIdParam,
  validateFileIdParam,
  validateFilingIdParam,
  validateInvoiceIdParam,
  validateInvitationIdParam,
  validateTeamMemberIdParam,
  validateUpdateTeamMemberRole,
  validateUpdateBusinessProfile,
  validateClientBusinessProfile,
  validateClientContact,
  validateCreateFiling,
  validateUpdateFilingTaxTypes,
  validateSubmitVatFiling,
  validateTaxConfiguration,
  validateTransactionComment,
  validateTransactionCommentStatus,
  validateTransactionCommentIdParam,
  validateTransactionReviewUpdate,
  validateFlaggedTransactionsQuery,
  validateFlaggedTransactionIdParam,
  validateFlaggedTransactionUpdate,
  validateUpgradeSubscription,
  validateCalculateVat,
  validateSubmitVatReturn,
  validateAddTransaction,
  validateUploadFinancialDocument,
  validateCreateInvoice,
  validateUpdateInvoice,
  validateUploadEvidenceDocument,
  validateConvertToInvoice,
  validateUpdateDocumentDetails,
  validateApproveDocument,
  validateRejectDocument,
  validateSignDocument,
  validateInviteTeamMember,
  validateAcceptTeamInvitation,
  validateUpdateConsultantBusiness,
};
