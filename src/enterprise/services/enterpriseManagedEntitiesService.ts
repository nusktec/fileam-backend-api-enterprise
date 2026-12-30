import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/database";

export interface ManagedEntityCard {
  id: string;
  name: string;
  type: "company" | "client";
  source: "created" | "invited";
  rcNumber: string | null;
  tin: string | null;
  email: string | null;
  status: string;
  createdAt: Date;
  /** Client allowed consultant to file on their behalf (clients only). */
  filingAuthorization?: boolean;
}

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Returns the workspace for an actively connected client, creating it when
 * missing or reclaiming it from a former consultant (as the invitation
 * acceptance flow does). A client has at most one active consultant
 * (partial unique index on consultant_connections), so any other owner is stale.
 * Returns null when the client is not connected.
 */
export async function ensureClientWorkspace(
  consultantUserId: string,
  clientUserId: string,
  db: Db = prisma,
): Promise<{ id: string; name: string } | null> {
  const connection = await db.consultantConnection.findFirst({
    where: { consultantUserId, userId: clientUserId, status: "active" },
    select: {
      invitation: { select: { invitedBusinessName: true } },
      user: {
        select: {
          email: true,
          firstName: true,
          lastName: true,
          organizationName: true,
          businesses: { take: 1, select: { name: true } },
        },
      },
    },
  });
  if (!connection) return null;

  const select = { id: true, name: true, ownerId: true };
  let company = await db.company.findUnique({
    where: { linkedUserId: clientUserId },
    select,
  });

  if (!company) {
    const { user, invitation } = connection;
    const name =
      invitation?.invitedBusinessName?.trim() ||
      user.businesses[0]?.name ||
      user.organizationName ||
      `${user.firstName} ${user.lastName}`.trim() ||
      user.email ||
      "Client";
    // skipDuplicates keeps concurrent first requests from failing on the unique key.
    await db.company.createMany({
      data: [
        {
          name,
          ownerId: consultantUserId,
          linkedUserId: clientUserId,
          managedByCompanyId: null,
        },
      ],
      skipDuplicates: true,
    });
    company = await db.company.findUnique({
      where: { linkedUserId: clientUserId },
      select,
    });
    if (!company) return null;
  }

  if (company.ownerId === consultantUserId) {
    return { id: company.id, name: company.name };
  }

  await db.company.updateMany({
    where: {
      id: company.id,
      ownerId: company.ownerId,
      // Re-check so a connection revoked mid-request cannot take the workspace back.
      linkedUser: {
        consultantConnections: {
          some: { consultantUserId, status: "active" },
        },
      },
    },
    data: { ownerId: consultantUserId },
  });
  const current = await db.company.findUnique({
    where: { id: company.id },
    select,
  });
  return current?.ownerId === consultantUserId
    ? { id: current.id, name: current.name }
    : null;
}

export async function listManagedEntities(
  consultantUserId: string,
  query?: string,
): Promise<ManagedEntityCard[]> {
  const connections = await prisma.consultantConnection.findMany({
    where: { consultantUserId, status: "active" },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          organizationName: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const clientUserIds = connections.map((c) => c.userId);
  const [clientCompanies, businesses] = await Promise.all([
    prisma.company.findMany({
      where: {
        ownerId: consultantUserId,
        linkedUserId: { in: clientUserIds },
      },
      select: { id: true, name: true, linkedUserId: true, createdAt: true },
      orderBy: { createdAt: "desc" },
    }),
    prisma.business.findMany({
      where: { userId: { in: clientUserIds } },
    }),
  ]);

  const businessByUser = new Map(businesses.map((b) => [b.userId, b]));
  const companyByUser = new Map(
    clientCompanies.map((c) => [c.linkedUserId!, c] as [string, typeof clientCompanies[0]]),
  );

  const entities: ManagedEntityCard[] = connections.map((conn) => {
    const user = conn.user;
    const business = businessByUser.get(conn.userId);
    const company = companyByUser.get(conn.userId);
    const displayName =
      company?.name ||
      user.organizationName ||
      business?.name ||
      `${user.firstName} ${user.lastName}`.trim() ||
      user.email ||
      "Unknown";
    return {
      id: conn.userId,
      name: displayName,
      type: "client" as const,
      source: "invited" as const,
      rcNumber: business?.rcNumber ?? null,
      tin: business?.tin ?? null,
      email: user.email ?? null,
      status: "Active",
      createdAt: company?.createdAt ?? conn.createdAt,
      filingAuthorization: conn.filingAuthorization,
    };
  });

  entities.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  if (!query || query.trim().length < 2) return entities;

  const q = query.trim().toLowerCase();
  return entities.filter(
    (e) =>
      e.name.toLowerCase().includes(q) ||
      (e.email ?? "").toLowerCase().includes(q) ||
      (e.rcNumber ?? "").toLowerCase().includes(q) ||
      (e.tin ?? "").toLowerCase().includes(q),
  );
}

export async function canAccessClient(
  consultantUserId: string,
  clientId: string,
): Promise<{ allowed: boolean; companyId?: string; linkedUserId?: string }> {
  const connection = await prisma.consultantConnection.findFirst({
    where: {
      consultantUserId,
      userId: clientId,
      status: "active",
    },
    select: { id: true },
  });
  if (!connection) return { allowed: false };

  const company =
    (await prisma.company.findFirst({
      where: {
        ownerId: consultantUserId,
        linkedUserId: clientId,
      },
      select: { id: true },
    })) ?? (await ensureClientWorkspace(consultantUserId, clientId));

  return {
    allowed: true,
    companyId: company?.id,
    linkedUserId: clientId,
  };
}
