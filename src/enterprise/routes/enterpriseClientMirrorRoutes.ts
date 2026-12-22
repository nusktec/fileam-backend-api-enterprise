import express from "express";
import { authenticate } from "../../middlewares/auth/authMiddleware";
import { enterpriseValidations } from "../../middlewares/validations/enterpriseValidation";
import { requireEnterpriseOnboardingComplete } from "../middlewares/requireEnterpriseOnboardingComplete";
import { requireConnectedClientUser } from "../middlewares/requireConnectedClientUser";
import { listRegisteredLiabilities, listAllLiabilityRepayments } from "../../mobile/controllers/liabilityRepaymentController";
import { getSupplierDashboard } from "../../mobile/controllers/suppliersController";
import { getCustomerDashboard } from "../../mobile/controllers/customersController";
import { listEmployers } from "../../mobile/controllers/employersController";
import { listPayers } from "../../mobile/controllers/payersController";
import { listBeneficiaries } from "../../mobile/controllers/beneficiariesController";
import { listPrepayments } from "../../mobile/controllers/prepaymentsController";
import { listEmployersValidation } from "../../middlewares/validations/employerValidation";
import { listPayersValidation } from "../../middlewares/validations/payerValidation";
import { listBeneficiariesValidation } from "../../middlewares/validations/beneficiaryValidation";

/**
 * Read-only mirrors of mobile list endpoints, scoped to a client the consultant
 * is actively connected to. Same query params and response shape as mobile.
 * Registered on the app router before `/clients/:clientId` so the 403 guard
 * applies to these paths only.
 */
const router = express.Router();

const mirrorGuard = [
  authenticate(),
  requireEnterpriseOnboardingComplete,
  ...enterpriseValidations.validateClientIdParam,
  requireConnectedClientUser,
];

router.get("/clients/:clientId/liabilities", ...mirrorGuard, listRegisteredLiabilities);
router.get(
  "/clients/:clientId/liabilities/repayments",
  ...mirrorGuard,
  listAllLiabilityRepayments,
);
router.get("/clients/:clientId/suppliers/dashboard", ...mirrorGuard, getSupplierDashboard);
router.get("/clients/:clientId/customers/dashboard", ...mirrorGuard, getCustomerDashboard);
router.get(
  "/clients/:clientId/employers",
  ...mirrorGuard,
  listEmployersValidation,
  listEmployers,
);
router.get(
  "/clients/:clientId/payers",
  ...mirrorGuard,
  listPayersValidation,
  listPayers,
);
router.get(
  "/clients/:clientId/beneficiaries",
  ...mirrorGuard,
  listBeneficiariesValidation,
  listBeneficiaries,
);
router.get("/clients/:clientId/prepayments", ...mirrorGuard, listPrepayments);

export default router;
