import express from "express";
import {
  inviteTeamMember,
  listTeamInvitations,
  getTeamInvitationByCode,
  acceptTeamInvitation,
  listTeamMembers,
  cancelTeamInvitation,
  resendTeamInvitation,
  updateTeamMember,
  removeTeamMember,
} from "../controllers/teamManagementController";
import { authenticate } from "../../middlewares/auth/authMiddleware";
import { requireEnterpriseOnboardingComplete } from "../middlewares/requireEnterpriseOnboardingComplete";
import { enterpriseValidations } from "../../middlewares/validations/enterpriseValidation";

const router = express.Router();

router.post(
  "/invitations",
  authenticate(),
  requireEnterpriseOnboardingComplete,
  enterpriseValidations.validateInviteTeamMember,
  inviteTeamMember,
);
router.get(
  "/invitations",
  authenticate(),
  requireEnterpriseOnboardingComplete,
  listTeamInvitations,
);
router.get(
  "/invitations/accept",
  getTeamInvitationByCode,
);
router.post(
  "/invitations/accept",
  express.json(),
  enterpriseValidations.validateAcceptTeamInvitation,
  acceptTeamInvitation,
);
router.get(
  "/members",
  authenticate(),
  requireEnterpriseOnboardingComplete,
  listTeamMembers,
);
router.delete(
  "/invitations/:id",
  authenticate(),
  requireEnterpriseOnboardingComplete,
  ...enterpriseValidations.validateInvitationIdParam,
  cancelTeamInvitation,
);
router.post(
  "/invitations/:id/resend",
  authenticate(),
  requireEnterpriseOnboardingComplete,
  ...enterpriseValidations.validateInvitationIdParam,
  resendTeamInvitation,
);
router.patch(
  "/members/:id",
  authenticate(),
  requireEnterpriseOnboardingComplete,
  express.json(),
  ...enterpriseValidations.validateTeamMemberIdParam,
  ...enterpriseValidations.validateUpdateTeamMemberRole,
  updateTeamMember,
);
router.delete(
  "/members/:id",
  authenticate(),
  requireEnterpriseOnboardingComplete,
  ...enterpriseValidations.validateTeamMemberIdParam,
  removeTeamMember,
);

export default router;
