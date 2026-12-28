import { WORKSPACE_STEP_TITLES } from "./vatWhtOverview";

export type FilingReadinessCheck = {
  key: string;
  label: string;
  met: boolean;
  description: string;
  fixPath: string;
};

const STEP_KEYS = [
  "tax_computation",
  "review_validation",
  "generate_package",
  "generate_forms",
  "review_filing",
  "download_print",
  "open_portal",
  "complete_submit",
  "upload_proof",
  "pay_tax",
  "upload_receipt",
  "mark_compliant",
] as const;

const STEP_DESCRIPTIONS: Record<(typeof STEP_KEYS)[number], string> = {
  tax_computation: "Confirm the tax computation for this return.",
  review_validation: "Review and validate the computation.",
  generate_package: "Generate the filing package.",
  generate_forms: "Generate the government forms.",
  review_filing: "Review the filing before download.",
  download_print: "Download and print the filing documents.",
  open_portal: "Open the tax authority portal.",
  complete_submit: "Complete and submit the return.",
  upload_proof: "Upload proof of submission.",
  pay_tax: "Pay the tax due.",
  upload_receipt: "Upload the payment receipt.",
  mark_compliant: "Mark the return as compliant.",
};

export function filingReadinessChecks(input: {
  taxType: string;
  filingId: string;
  currentStep?: number | null;
  completedSteps?: unknown;
  submittedAt?: Date | null;
  documentUrl?: string | null;
  submissionProofUrl?: string | null;
  receiptUrl?: string | null;
  paymentReceiptUrl?: string | null;
  rrr?: string | null;
  status?: string | null;
}): FilingReadinessCheck[] {
  const completed = new Set<number>();
  if (Array.isArray(input.completedSteps)) {
    for (const n of input.completedSteps) {
      if (typeof n === "number") completed.add(n);
    }
  }
  const current = input.currentStep ?? 1;
  const paid = input.status === "paid" || input.status === "overpaid";

  return STEP_KEYS.map((key, index) => {
    const step = index + 1;
    let met = completed.has(step) || current > step;
    if (step === 8) met = met || input.submittedAt != null;
    if (step === 9) {
      met =
        met ||
        Boolean(
          (input.submissionProofUrl && input.submissionProofUrl.trim()) ||
            (input.documentUrl && input.documentUrl.trim()),
        );
    }
    if (step === 10) met = met || Boolean(input.rrr && input.rrr.trim()) || paid;
    if (step === 11) {
      met =
        met ||
        Boolean(
          (input.paymentReceiptUrl && input.paymentReceiptUrl.trim()) ||
            (input.receiptUrl && input.receiptUrl.trim()),
        );
    }
    if (step === 12) met = met || paid;
    const tax = input.taxType.trim().toLowerCase();
    return {
      key,
      label: WORKSPACE_STEP_TITLES[step] ?? `Step ${step}`,
      met,
      description: STEP_DESCRIPTIONS[key],
      fixPath: `/filings/${tax}/workspace?filingId=${input.filingId}&step=${step}`,
    };
  });
}

export function completionFromChecks(checks: FilingReadinessCheck[]): {
  completionPercent: number;
  completion: { met: number; total: number; items: FilingReadinessCheck[] };
} {
  const met = checks.filter((c) => c.met).length;
  const total = checks.length;
  return {
    completionPercent: total === 0 ? 0 : Math.round((met / total) * 100),
    completion: { met, total, items: checks },
  };
}

export function isFabricatedSubmissionReference(
  ref: string | null | undefined,
): boolean {
  const v = (ref ?? "").trim();
  return /^(WHT|VAT|PAYE|PIT|CIT)-\d{6}-/i.test(v);
}
