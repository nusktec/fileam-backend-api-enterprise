import { prisma } from "../../config/database";

/** FIRS VAT rate in percent. */
export const INVOICE_VAT_RATE_PERCENT = 7.5;
/** Invoices at or above this amount (NGN) need a high-value declaration. */
export const INVOICE_HIGH_VALUE_THRESHOLD_NGN = 5_000_000;

export type InvoiceComplianceCheck = {
  rule: "tin_present" | "vat_rate" | "invoice_number" | "high_value_threshold";
  label: string;
  passed: boolean;
  detail: string | null;
};

/** TIN of the client's business profile, or null when not set. */
export async function getClientTin(clientUserId: string | null): Promise<string | null> {
  if (!clientUserId) return null;
  const business = await prisma.business.findFirst({
    where: { userId: clientUserId },
    select: { tin: true },
  });
  const tin = business?.tin?.trim();
  return tin ? tin : null;
}

/**
 * Compliance checks for an invoice. The invoice does not store a VAT rate or a
 * high-value declaration, so those checks fail with a detail explaining what
 * is missing rather than passing silently.
 */
export function buildInvoiceComplianceChecks(input: {
  invoiceNumber: string;
  totalAmount: number;
  tin: string | null;
}): InvoiceComplianceCheck[] {
  const highValue = input.totalAmount >= INVOICE_HIGH_VALUE_THRESHOLD_NGN;
  return [
    {
      rule: "tin_present",
      label: "TIN on business profile",
      passed: Boolean(input.tin),
      detail: input.tin ? null : "No TIN is set on the client's business profile",
    },
    {
      rule: "vat_rate",
      label: `VAT rate ${INVOICE_VAT_RATE_PERCENT}%`,
      passed: false,
      detail: `No VAT rate is recorded on this invoice; the applicable rate is ${INVOICE_VAT_RATE_PERCENT}%`,
    },
    {
      rule: "invoice_number",
      label: "Invoice number present",
      passed: input.invoiceNumber.trim().length > 0,
      detail: null,
    },
    {
      rule: "high_value_threshold",
      label: `High-value threshold (₦${INVOICE_HIGH_VALUE_THRESHOLD_NGN.toLocaleString("en-NG")})`,
      passed: !highValue,
      detail: highValue
        ? `Invoice total is ₦${input.totalAmount.toLocaleString("en-NG")}; no high-value declaration is recorded`
        : null,
    },
  ];
}
