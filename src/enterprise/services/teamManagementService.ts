import bcrypt from "bcryptjs";
import { prisma } from "../../config/database";
import { sendTeamInvitationEmail } from "../../services/emailService";
import { RandomAscii } from "../../utils/tools";
import type { TeamMemberRole } from "@prisma/client";

const INVITATION_EXPIRY_DAYS = 7;
const CODE_LENGTH = 32;

function getSetPasswordUrl(code: string): string {
  const baseUrl = process.env.BASE_URL || "https://fileam.app";
  return `${baseUrl}/enterprise/team-invite/accept?code=${code}`;
}

/** A pending invitation past its expiry is reported as `expired`. */
function effectiveInvitationStatus(
  status: "pending" | "accepted" | "expired",
  expiresAt: Date,
): "pending" | "accepted" | "expired" {
  if (status === "pending" && expiresAt < new Date()) return "expired";
  return status;
}

async function sendInvitationEmailFor(
  consultantUserId: string,
  invitation: { email: string; name: string; role: TeamMemberRole; code: string },
) {
  const consultant = await prisma.user.findUnique({
    where: { id: consultantUserId },
    select: { firstName: true, lastName: true, organizationName: true },
  });
  const inviterName =
    consultant?.organizationName ??
    ([consultant?.firstName, consultant?.lastName].filter(Boolean).join(" ") ||
      "A team member");
  const roleLabel =
    invitation.role === "admin" ? "Admin" : "Consultant (records and filing)";
  return sendTeamInvitationEmail(
    invitation.email,
    invitation.name,
    inviterName,
    roleLabel,
    getSetPasswordUrl(invitation.code),
  );
}

export const teamManagementService = {
  async inviteTeamMember(
    consultantUserId: string,
    data: { name: string; email: string; role: TeamMemberRole },
  ) {
    const existingUser = await prisma.user.findUnique({
      where: { email: data.email.toLowerCase().trim() },
    });
    if (existingUser) {
      const alreadyMember = await prisma.consultantTeamMember.findUnique({
        where: {
          consultantUserId_memberUserId: {
            consultantUserId,
            memberUserId: existingUser.id,
          },
        },
      });
      if (alreadyMember) {
        return {
          success: false as const,
          message: "This user is already a team member",
        };
      }
    }

    const pendingInvite = await prisma.teamMemberInvitation.findFirst({
      where: {
        consultantUserId,
        email: data.email.toLowerCase().trim(),
        status: "pending",
        expiresAt: { gt: new Date() },
      },
    });
    if (pendingInvite) {
      return {
        success: false as const,
        message: "An invitation has already been sent to this email",
      };
    }

    const code = RandomAscii(CODE_LENGTH);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + INVITATION_EXPIRY_DAYS);

    const invitation = await prisma.teamMemberInvitation.create({
      data: {
        consultantUserId,
        email: data.email.toLowerCase().trim(),
        name: data.name.trim(),
        role: data.role,
        code,
        expiresAt,
      },
    });

    const consultant = await prisma.user.findUnique({
      where: { id: consultantUserId },
      select: { firstName: true, lastName: true, organizationName: true },
    });
    const inviterName =
      consultant?.organizationName ??
      [consultant?.firstName, consultant?.lastName].filter(Boolean).join(" ") ??
      "A team member";

    const roleLabel = data.role === "admin" ? "Admin" : "Consultant (records and filing)";
    const setPasswordUrl = getSetPasswordUrl(code);

    const emailResult = await sendTeamInvitationEmail(
      invitation.email,
      invitation.name,
      inviterName,
      roleLabel,
      setPasswordUrl,
    );

    if (!emailResult.success) {
      await prisma.teamMemberInvitation.delete({
        where: { id: invitation.id },
      });
      return {
        success: false as const,
        message: "Failed to send invitation email",
      };
    }

    return {
      success: true as const,
      data: {
        id: invitation.id,
        email: invitation.email,
        name: invitation.name,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt,
      },
    };
  },

  async listInvitations(consultantUserId: string) {
    const invitations = await prisma.teamMemberInvitation.findMany({
      where: { consultantUserId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        status: true,
        expiresAt: true,
        createdAt: true,
      },
    });
    const rows = invitations.map((i) => ({
      ...i,
      status: effectiveInvitationStatus(i.status, i.expiresAt),
    }));
    const pendingCount = rows.filter((i) => i.status === "pending").length;
    return {
      invitations: rows,
      pendingCount,
    };
  },

  async getInvitationByCode(code: string) {
    const invitation = await prisma.teamMemberInvitation.findUnique({
      where: { code },
      include: {
        consultantUser: {
          select: { firstName: true, lastName: true, organizationName: true },
        },
      },
    });
    if (!invitation) return null;
    if (invitation.status !== "pending") return null;
    if (invitation.expiresAt < new Date()) return null;
    return {
      id: invitation.id,
      email: invitation.email,
      name: invitation.name,
      role: invitation.role,
      inviterName:
        invitation.consultantUser.organizationName ??
        [invitation.consultantUser.firstName, invitation.consultantUser.lastName]
          .filter(Boolean)
          .join(" ") ??
        "Team",
    };
  },

  async acceptInvitation(code: string, password: string) {
    const invitation = await prisma.teamMemberInvitation.findUnique({
      where: { code },
      include: { consultantUser: true },
    });
    if (!invitation) {
      return { success: false as const, message: "Invalid invitation code" };
    }
    if (invitation.status !== "pending") {
      return { success: false as const, message: "Invitation already used" };
    }
    if (invitation.expiresAt < new Date()) {
      return { success: false as const, message: "Invitation has expired" };
    }
    if (!password || password.length < 6) {
      return { success: false as const, message: "Password must be at least 6 characters" };
    }

    let user = await prisma.user.findUnique({
      where: { email: invitation.email },
    });

    if (user) {
      const existingMember = await prisma.consultantTeamMember.findUnique({
        where: {
          consultantUserId_memberUserId: {
            consultantUserId: invitation.consultantUserId,
            memberUserId: user.id,
          },
        },
      });
      if (existingMember) {
        return { success: false as const, message: "You are already a team member" };
      }
    } else {
      const hashedPassword = await bcrypt.hash(password, 10);
      user = await prisma.user.create({
        data: {
          email: invitation.email,
          password: hashedPassword,
          firstName: invitation.name.split(" ")[0] || invitation.name,
          lastName: invitation.name.split(" ").slice(1).join(" ") || "",
          verified: true,
          enterpriseOnboardingComplete: true,
          enterpriseOnboardingStep: "complete",
        },
      });
    }

    await prisma.$transaction([
      prisma.consultantTeamMember.create({
        data: {
          consultantUserId: invitation.consultantUserId,
          memberUserId: user.id,
          role: invitation.role,
        },
      }),
      prisma.teamMemberInvitation.update({
        where: { id: invitation.id },
        data: {
          status: "accepted",
          acceptedAt: new Date(),
          acceptedUserId: user.id,
        },
      }),
    ]);

    return {
      success: true as const,
      data: { userId: user.id, email: user.email },
    };
  },

  async listTeamMembers(consultantUserId: string) {
    const members = await prisma.consultantTeamMember.findMany({
      where: { consultantUserId },
      include: {
        member: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });
    return members.map((m) => ({
      id: m.id,
      userId: m.member.id,
      email: m.member.email,
      name: `${m.member.firstName} ${m.member.lastName}`.trim() || m.member.email,
      role: m.role,
      joinedAt: m.createdAt,
    }));
  },

  /** Cancel a pending invitation owned by this consultant (deletes the row). */
  async cancelInvitation(consultantUserId: string, invitationId: string) {
    const invitation = await prisma.teamMemberInvitation.findFirst({
      where: { id: invitationId, consultantUserId },
    });
    if (!invitation) {
      return { success: false as const, status: 404, message: "Invitation not found" };
    }
    if (invitation.status === "accepted") {
      return {
        success: false as const,
        status: 409,
        message: "This invitation has already been accepted and cannot be cancelled",
      };
    }
    await prisma.teamMemberInvitation.delete({ where: { id: invitation.id } });
    return { success: true as const, data: { id: invitation.id, cancelled: true } };
  },

  /** Re-issue a pending or expired invitation: new code, new expiry, new email. */
  async resendInvitation(consultantUserId: string, invitationId: string) {
    const invitation = await prisma.teamMemberInvitation.findFirst({
      where: { id: invitationId, consultantUserId },
    });
    if (!invitation) {
      return { success: false as const, status: 404, message: "Invitation not found" };
    }
    if (invitation.status === "accepted") {
      return {
        success: false as const,
        status: 409,
        message: "This invitation has already been accepted",
      };
    }
    const code = RandomAscii(CODE_LENGTH);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + INVITATION_EXPIRY_DAYS);
    const updated = await prisma.teamMemberInvitation.update({
      where: { id: invitation.id },
      data: { code, expiresAt, status: "pending" },
    });
    const emailResult = await sendInvitationEmailFor(consultantUserId, updated);
    if (!emailResult.success) {
      return {
        success: false as const,
        status: 502,
        message: "Invitation was renewed but the email could not be sent",
      };
    }
    return {
      success: true as const,
      data: {
        id: updated.id,
        email: updated.email,
        name: updated.name,
        role: updated.role,
        status: "pending" as const,
        expiresAt: updated.expiresAt,
      },
    };
  },

  /** Change a member's role. `id` is the ConsultantTeamMember row id. */
  async updateTeamMemberRole(
    consultantUserId: string,
    memberRowId: string,
    role: TeamMemberRole,
  ) {
    const member = await prisma.consultantTeamMember.findFirst({
      where: { id: memberRowId, consultantUserId },
      include: {
        member: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });
    if (!member) {
      return { success: false as const, status: 404, message: "Team member not found" };
    }
    const updated = await prisma.consultantTeamMember.update({
      where: { id: member.id },
      data: { role },
      include: {
        member: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });
    return {
      success: true as const,
      data: {
        id: updated.id,
        userId: updated.member.id,
        email: updated.member.email,
        name:
          `${updated.member.firstName} ${updated.member.lastName}`.trim() ||
          updated.member.email,
        role: updated.role,
        joinedAt: updated.createdAt,
      },
    };
  },

  /** Remove a member; their access to this consultant workspace ends. */
  async removeTeamMember(consultantUserId: string, memberRowId: string) {
    const member = await prisma.consultantTeamMember.findFirst({
      where: { id: memberRowId, consultantUserId },
    });
    if (!member) {
      return { success: false as const, status: 404, message: "Team member not found" };
    }
    await prisma.consultantTeamMember.delete({ where: { id: member.id } });
    return { success: true as const, data: { id: member.id, removed: true } };
  },
};
