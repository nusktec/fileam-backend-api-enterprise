import express from "express";
import { authenticate } from "../../middlewares/auth/authMiddleware";
import { requireOnboardingComplete } from "../../middlewares/requireOnboardingComplete";
import { validateIdParam } from "../../middlewares/validations/mobileValidation";
import { withPagination } from "../../middlewares/paginationMiddleware";
import {
  getTransactionComment,
  listTransactionCommentMessages,
  listTransactionComments,
  replyTransactionComment,
  resolveTransactionComment,
} from "../controllers/transactionCommentsController";

const router = express.Router();

router.use(authenticate(), requireOnboardingComplete);

router.get("/", withPagination("updatedAt"), listTransactionComments);
router.get("/:id", validateIdParam, getTransactionComment);
router.get("/:id/messages", validateIdParam, listTransactionCommentMessages);
router.post(
  "/:id/messages",
  validateIdParam,
  express.json(),
  replyTransactionComment,
);
router.post("/:id/resolve", validateIdParam, resolveTransactionComment);

export default router;
