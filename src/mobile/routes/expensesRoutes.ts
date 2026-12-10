import express from "express";
import {
  listExpenses,
  getExpensesSummary,
  getExpenseById,
  getExpenseDetails,
  createExpense,
  bulkCreateExpenses,
  updateExpense,
  updateExpensePaymentStatus,
  downloadExpenseReceipt,
  deleteExpense,
  getExpenseUndoCheck,
  undoExpense,
  flagExpenseForReview,
} from "../controllers/expensesController";
import { authenticate } from "../../middlewares/auth/authMiddleware";
import { requireOnboardingComplete } from "../../middlewares/requireOnboardingComplete";
import {
  createExpenseValidation,
  bulkCreateExpensesValidation,
} from "../../middlewares/validations/expensesValidation";
import { listExpensesValidation } from "../../middlewares/validations/listExpensesValidation";
import { updateExpenseValidation } from "../../middlewares/validations/updateExpenseValidation";
import { updateExpensePaymentStatusValidation } from "../../middlewares/validations/expensePaymentStatusValidation";
import { validateIdParam } from "../../middlewares/validations/mobileValidation";
import { expenseUndoValidation } from "../../middlewares/validations/recordUndoValidation";
import { withPagination } from "../../middlewares/paginationMiddleware";

const router = express.Router();

router.use(authenticate(), requireOnboardingComplete);

router.get("/", withPagination("expenseDate"), listExpensesValidation, listExpenses);
router.get("/summary", getExpensesSummary);
router.post(
  "/bulk",
  (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
  ) => {
    if (!req.body?.items && Array.isArray(req.body?.expenses)) {
      req.body.items = req.body.expenses;
    }
    next();
  },
  bulkCreateExpensesValidation,
  bulkCreateExpenses,
);
router.delete("/:id", validateIdParam, deleteExpense);
router.get("/:id/undo", validateIdParam, getExpenseUndoCheck);
router.post(
  "/:id/undo",
  validateIdParam,
  express.json(),
  expenseUndoValidation,
  undoExpense,
);
router.post("/:id/review", validateIdParam, flagExpenseForReview);
router.get("/:id/details", validateIdParam, getExpenseDetails);
router.get("/:id/download-receipt", validateIdParam, downloadExpenseReceipt);
router.patch(
  "/:id/payment-status",
  validateIdParam,
  express.json(),
  updateExpensePaymentStatusValidation,
  updateExpensePaymentStatus,
);
router.patch(
  "/:id",
  validateIdParam,
  express.json(),
  updateExpenseValidation,
  updateExpense,
);
router.get("/:id", validateIdParam, getExpenseById);
router.post("/", createExpenseValidation, createExpense);

export default router;
