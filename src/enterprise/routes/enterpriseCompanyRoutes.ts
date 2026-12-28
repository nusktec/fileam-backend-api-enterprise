import express from "express";
import enterpriseBusinessProfileRoutes from "./enterpriseBusinessProfileRoutes";
import enterpriseTaxComputationRoutes from "./enterpriseTaxComputationRoutes";
import enterpriseFinancialsRoutes from "./enterpriseFinancialsRoutes";
import enterpriseEvidenceVaultRoutes from "./enterpriseEvidenceVaultRoutes";
import enterpriseFilingsRoutes from "./enterpriseFilingsRoutes";
import enterpriseReportsRoutes from "./enterpriseReportsRoutes";
import enterpriseAssetsRoutes from "./enterpriseAssetsRoutes";
import { classifyBankStatement } from "../controllers/specBacklogController";
import {
  putClientBusinessProfile,
  putClientContact,
  getClientDetailsHandler,
  getClientDashboardHandler,
} from "../controllers/clientBusinessProfileController";
import {
  getTaxConfigurationHandler,
  putTaxConfiguration,
} from "../controllers/clientTaxConfigurationController";
import {
  getTransactionDetail,
  getTransactionComments,
  getTransactionEvidence,
  getTransactionAuditLog,
  postTransactionComment,
  patchTransactionCommentStatus,
  markTransactionCommentsRead,
  deleteTransactionComment,
  patchTransactionReview,
} from "../controllers/transactionDetailController";
import {
  listTaxAdjustments,
  createTaxAdjustment,
  confirmTaxAdjustment,
  reviewTaxAdjustments,
  getTaxAdjustmentYear,
  getAmendmentWindow,
} from "../controllers/taxAdjustmentsController";
import { getProfitability } from "../controllers/profitabilityReportController";
import {
  listClientEvidence,
  getClientEvidenceById,
} from "../controllers/enterpriseEvidenceVaultController";
import {
  createClientSale,
  createClientExpense,
} from "../controllers/enterpriseClientTransactionsController";
import { createSaleValidation } from "../../middlewares/validations/salesValidation";
import { createExpenseValidation } from "../../middlewares/validations/expensesValidation";
import { withPagination } from "../../middlewares/paginationMiddleware";
import { enterpriseValidations } from "../../middlewares/validations/enterpriseValidation";

const router = express.Router({ mergeParams: true });

router.get("/details", getClientDetailsHandler);
router.get("/dashboard", getClientDashboardHandler);
router.put(
  "/client-business-profile",
  ...enterpriseValidations.validateClientBusinessProfile,
  putClientBusinessProfile,
);
router.put(
  "/client-contact",
  ...enterpriseValidations.validateClientContact,
  putClientContact,
);
router.get("/tax-configuration", getTaxConfigurationHandler);
router.put(
  "/tax-configuration",
  ...enterpriseValidations.validateTaxConfiguration,
  putTaxConfiguration,
);

router.get("/transactions/:transactionId", getTransactionDetail);
router.get(
  "/transactions/:transactionId/comments",
  getTransactionComments,
);
router.get(
  "/transactions/:transactionId/evidence",
  getTransactionEvidence,
);
router.get(
  "/transactions/:transactionId/audit-log",
  getTransactionAuditLog,
);

router.get("/tax-adjustments", listTaxAdjustments);
router.post("/tax-adjustments", createTaxAdjustment);
router.post("/tax-adjustments/review", reviewTaxAdjustments);
router.post("/tax-adjustments/:adjId/confirm", confirmTaxAdjustment);
router.get("/tax-adjustments/:year/amendment-window", getAmendmentWindow);
router.get("/tax-adjustments/:year", getTaxAdjustmentYear);

router.get("/profitability", getProfitability);
router.get("/evidence", withPagination("documentDate"), listClientEvidence);
router.get("/evidence/:id", getClientEvidenceById);
router.post("/sales", createSaleValidation, createClientSale);
router.post("/expenses", createExpenseValidation, createClientExpense);
router.post(
  "/transactions/:transactionId/comments",
  ...enterpriseValidations.validateTransactionComment,
  postTransactionComment,
);
router.patch(
  "/transactions/:transactionId/comments/status",
  ...enterpriseValidations.validateTransactionCommentStatus,
  patchTransactionCommentStatus,
);
router.post(
  "/transactions/:transactionId/comments/read",
  markTransactionCommentsRead,
);
router.delete(
  "/transactions/:transactionId/comments/:commentId",
  ...enterpriseValidations.validateTransactionCommentIdParam,
  deleteTransactionComment,
);
router.patch(
  "/transactions/:transactionId/review",
  ...enterpriseValidations.validateTransactionReviewUpdate,
  patchTransactionReview,
);
router.patch(
  "/tax-configuration",
  ...enterpriseValidations.validateTaxConfiguration,
  putTaxConfiguration,
);

router.use("/business-profile", enterpriseBusinessProfileRoutes);
router.use("/", enterpriseTaxComputationRoutes);
router.post("/bank-statement/classify-all", classifyBankStatement);
router.use("/financials", enterpriseFinancialsRoutes);
router.use("/evidence-vault", enterpriseEvidenceVaultRoutes);
router.use("/filings", enterpriseFilingsRoutes);
router.use("/reports", enterpriseReportsRoutes);
router.use("/assets", enterpriseAssetsRoutes);

export default router;
