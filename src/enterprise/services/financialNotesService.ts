import { prisma } from "../../config/database";
import { HttpReplyError } from "../../utils/httpReplyError";

export const financialNotesService = {
  async list(clientUserId: string, dateFrom?: string, dateTo?: string) {
    const where: {
      clientUserId: string;
      dateFrom?: { gte?: Date };
      dateTo?: { lte?: Date };
    } = { clientUserId };
    if (dateFrom) where.dateFrom = { gte: new Date(dateFrom) };
    if (dateTo) where.dateTo = { lte: new Date(dateTo) };
    const rows = await prisma.financialStatementNote.findMany({
      where,
      orderBy: { createdAt: "desc" },
    });
    return rows.map((r) => ({
      id: r.id,
      section: r.section,
      lineItem: r.lineItem,
      amount: Number(r.amount),
      dateFrom: r.dateFrom.toISOString().slice(0, 10),
      dateTo: r.dateTo.toISOString().slice(0, 10),
      text: r.text,
      createdBy: r.createdBy,
      createdAt: r.createdAt.toISOString(),
    }));
  },

  async create(
    clientUserId: string,
    createdBy: string,
    body: Record<string, unknown>,
  ) {
    const section = typeof body.section === "string" ? body.section.trim() : "";
    const lineItem = typeof body.lineItem === "string" ? body.lineItem.trim() : "";
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const dateFrom = typeof body.dateFrom === "string" ? body.dateFrom : "";
    const dateTo = typeof body.dateTo === "string" ? body.dateTo : "";
    const amount = typeof body.amount === "number" ? body.amount : Number(body.amount);
    if (!section || !lineItem || !text || !dateFrom || !dateTo) {
      throw new HttpReplyError(
        400,
        "section, lineItem, amount, dateFrom, dateTo and text are required",
      );
    }
    if (!Number.isFinite(amount)) {
      throw new HttpReplyError(400, "amount must be a number");
    }
    const row = await prisma.financialStatementNote.create({
      data: {
        clientUserId,
        section,
        lineItem,
        amount,
        dateFrom: new Date(dateFrom),
        dateTo: new Date(dateTo),
        text,
        createdBy,
      },
    });
    return {
      id: row.id,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
    };
  },
};
