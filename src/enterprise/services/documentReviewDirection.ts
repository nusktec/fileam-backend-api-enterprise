import { prisma } from "../../config/database";
import { liveExpenseWhere, liveSaleWhere } from "../../utils/liveBookQuery";

export type DocumentDirection = "income" | "expense";

type ReviewableDocument = {
  id: string;
  companyId: string;
  documentType: string;
  description: string | null;
  vendor: string | null;
  vendorTin: string | null;
  fileUrl: string | null;
};

function words(value: string | null | undefined): string {
  return (value ?? "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const EXPENSE_TYPE =
  /\b(expenses?|expenditures?|purchases?|purchasing|suppliers?|vendors?|bills?|payables?|ap|costs?|cogs|procurement|input vat)\b/;
const INCOME_TYPE =
  /\b(sales?|income|revenue|receivables?|ar|customers?|clients?|output vat)\b/;

const EXPENSE_TEXT =
  /\b(expenses?|purchases?|purchased|bought|suppliers?|vendors?|payables?|cost of (sales|goods)|paid to|payment to)\b/;
const INCOME_TEXT =
  /\b(sales? (invoice|order|transaction|document)s?|sold to|(invoice|receipt) (to|for) (a |the |our )?(customer|client)s?|(received|payment) from (a |the |our )?(customer|client)s?|(customer|client) (invoice|receipt|payment)s?)\b/;

function fromText(text: string): DocumentDirection | null {
  if (!text) return null;
  if (EXPENSE_TEXT.test(text)) return "expense";
  if (INCOME_TEXT.test(text)) return "income";
  return null;
}

function fileNameWords(url: string | null): string {
  if (!url) return "";
  const last = url.split(/[?#]/)[0].split("/").pop() ?? "";
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    // keep raw
  }
  return words(name.replace(/\.[a-z0-9]+$/i, ""));
}

function partyName(value: string | null | undefined): string {
  return words(value)
    .replace(/\b(ltd|limited|plc|llc|inc|nig|nigeria|enterprises?|company|co|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tinKey(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Direction of a reviewed financial document. Uploaded invoices, bills and
 * receipts come from suppliers by default; only evidence of a sale makes
 * them income.
 */
export async function resolveDocumentDirection(
  doc: ReviewableDocument,
): Promise<DocumentDirection> {
  const type = words(doc.documentType);
  if (EXPENSE_TYPE.test(type)) return "expense";

  const [linkedInvoice, company] = await Promise.all([
    prisma.enterpriseInvoice.findFirst({
      where: { companyId: doc.companyId, financialDocumentId: doc.id },
      select: { id: true },
    }),
    prisma.company.findUnique({
      where: { id: doc.companyId },
      select: {
        name: true,
        linkedUserId: true,
        enterpriseBusinessProfile: { select: { companyName: true, tin: true } },
      },
    }),
  ]);
  if (linkedInvoice) return "income";

  const userId = company?.linkedUserId ?? null;
  const fileUrl = doc.fileUrl?.trim();
  if (userId && fileUrl) {
    const [expense, sale] = await Promise.all([
      prisma.expense.findFirst({
        where: { ...liveExpenseWhere(userId), receiptUrl: fileUrl },
        select: { id: true },
      }),
      prisma.sale.findFirst({
        where: {
          ...liveSaleWhere(userId),
          OR: [{ documentUrl: fileUrl }, { receiptUrl: fileUrl }],
        },
        select: { id: true },
      }),
    ]);
    if (expense && !sale) return "expense";
    if (sale && !expense) return "income";
  }

  if (INCOME_TYPE.test(type)) return "income";

  const vendor = partyName(doc.vendor);
  const vendorTin = tinKey(doc.vendorTin);
  if (vendor || vendorTin) {
    const business = userId
      ? await prisma.business.findFirst({
          where: { userId },
          select: { name: true, tin: true },
        })
      : null;
    const ownNames = [
      company?.name,
      company?.enterpriseBusinessProfile?.companyName,
      business?.name,
    ].map(partyName);
    const ownTins = [company?.enterpriseBusinessProfile?.tin, business?.tin].map(tinKey);
    // The business issued this document itself.
    if ((vendor && ownNames.includes(vendor)) || (vendorTin && ownTins.includes(vendorTin))) {
      return "income";
    }
  }

  const hinted = fromText(words(doc.description)) ?? fromText(fileNameWords(doc.fileUrl));
  if (hinted) return hinted;

  if (vendor || vendorTin) {
    const matches = (p: { name?: string | null; businessName?: string | null; tin?: string | null }) =>
      (Boolean(vendor) && (partyName(p.name) === vendor || partyName(p.businessName) === vendor)) ||
      (Boolean(vendorTin) && tinKey(p.tin) === vendorTin);

    const rawVendor = doc.vendor?.trim() ?? "";
    const rawTin = doc.vendorTin?.trim() ?? "";
    const or = [
      ...(rawVendor
        ? [
            { name: { equals: rawVendor, mode: "insensitive" as const } },
            { businessName: { equals: rawVendor, mode: "insensitive" as const } },
          ]
        : []),
      ...(rawTin ? [{ tin: { equals: rawTin, mode: "insensitive" as const } }] : []),
    ];
    const select = { name: true, businessName: true, tin: true };
    const [suppliers, customers, invoicedClient] = await Promise.all([
      userId ? prisma.supplier.findMany({ where: { userId, OR: or }, select }) : [],
      userId ? prisma.customer.findMany({ where: { userId, OR: or }, select }) : [],
      rawVendor
        ? prisma.enterpriseInvoice.findFirst({
            where: {
              companyId: doc.companyId,
              clientName: { equals: rawVendor, mode: "insensitive" },
            },
            select: { id: true },
          })
        : null,
    ]);
    if (suppliers.some(matches)) return "expense";
    if (customers.some(matches) || invoicedClient) return "income";
    // Placeholder counterparty used by seeded sales invoices.
    if (vendor === "client" || vendor === "customer") return "income";
  }

  return "expense";
}
