import express from "express";
import {
  listSales,
  getSaleById,
  getSaleDetails,
  createSale,
  bulkCreateSales,
  updateSale,
  downloadSaleInvoice,
  markInvoicePaid,
  updateSalePaymentStatus,
  deleteSale,
  getSaleUndoCheck,
  undoSale,
  flagSaleForReview,
} from "../controllers/salesController";
import { authenticate } from "../../middlewares/auth/authMiddleware";
import { requireOnboardingComplete } from "../../middlewares/requireOnboardingComplete";
import {
  createSaleValidation,
  bulkCreateSalesValidation,
} from "../../middlewares/validations/salesValidation";
import { updateSaleValidation } from "../../middlewares/validations/updateSaleValidation";
import { updateSalePaymentStatusValidation } from "../../middlewares/validations/salePaymentStatusValidation";
import { validateIdParam } from "../../middlewares/validations/mobileValidation";
import { saleUndoValidation } from "../../middlewares/validations/recordUndoValidation";
import { withPagination } from "../../middlewares/paginationMiddleware";

const router = express.Router();

router.use(authenticate(), requireOnboardingComplete);

router.get("/", withPagination("saleDate"), listSales);
router.post(
  "/bulk",
  (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
  ) => {
    if (!req.body?.items && Array.isArray(req.body?.sales)) {
      req.body.items = req.body.sales;
    }
    next();
  },
  bulkCreateSalesValidation,
  bulkCreateSales,
);
router.delete("/:id", validateIdParam, deleteSale);
router.post("/:id/mark-paid", validateIdParam, markInvoicePaid);
router.patch(
  "/:id/payment-status",
  validateIdParam,
  express.json(),
  updateSalePaymentStatusValidation,
  updateSalePaymentStatus,
);
router.get("/:id/undo", validateIdParam, getSaleUndoCheck);
router.post(
  "/:id/undo",
  validateIdParam,
  express.json(),
  saleUndoValidation,
  undoSale,
);
router.post("/:id/review", validateIdParam, flagSaleForReview);
router.get("/:id/details", validateIdParam, getSaleDetails);
router.get("/:id/download-invoice", validateIdParam, downloadSaleInvoice);
router.patch(
  "/:id",
  validateIdParam,
  express.json(),
  updateSaleValidation,
  updateSale,
);
router.get("/:id", validateIdParam, getSaleById);
router.post("/", createSaleValidation, createSale);

export default router;
