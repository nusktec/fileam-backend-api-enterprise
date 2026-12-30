import { WORKSPACE_STEP_TITLES } from "./vatWhtOverview";

export type FilingReadinessCheck = {
  key: string;
  label: string;
  met: boolean;
  description: string;
  fixPath: string;
};

export type EnterpriseFilingReadinessCheck = FilingReadinessCheck & {
  step: number;
  stepKey: string;
};

export const FILING_STEP_KEYS = [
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

export type FilingStepKey = (typeof FILING_STEP_KEYS)[number];

export const FILING_STEP_COUNT = FILING_STEP_KEYS.length;
export const FILING_STEP = {
  SUBMIT: 8,
  PROOF: 9,
  PAYMENT: 10,
  RECEIPT: 11,
  COMPLIANT: 12,
} as const;

const STEP_DESCRIPTIONS: Record<FilingStepKey, string> = {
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

export type FilingProgressInput = {
  currentStep?: number | null;
  completedSteps?: unknown;
  status?: string | null;
};

export function filingStepTitle(step: number): string {
  return WORKSPACE_STEP_TITLES[step] ?? `Step ${step}`;
}

export function filingStepKey(step: number): string {
  return FILING_STEP_KEYS[step - 1] ?? `step_${step}`;
}

/** Accepts 1, "1", "step-1", a step key or a step title. */
export function parseFilingStep(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= FILING_STEP_COUNT
      ? value
      : null;
  }
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  if (!raw) return null;
  const numeric = /^(?:step[\s_-]*)?(\d+)$/.exec(raw);
  if (numeric) return parseFilingStep(Number(numeric[1]));
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const wanted = norm(raw);
  for (let i = 0; i < FILING_STEP_COUNT; i++) {
    if (norm(FILING_STEP_KEYS[i]!) === wanted) return i + 1;
    if (norm(filingStepTitle(i + 1)) === wanted) return i + 1;
  }
  return null;
}

export function normalizeFilingSteps(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const steps = new Set<number>();
  for (const v of value) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= FILING_STEP_COUNT) steps.add(n);
  }
  return [...steps].sort((a, b) => a - b);
}

export function allFilingSteps(): number[] {
  return Array.from({ length: FILING_STEP_COUNT }, (_, i) => i + 1);
}

/**
 * The single record of filing progress: `tax_payables.completed_steps`.
 * Steps before `current_step` also count, because the mobile wizard can skip
 * recording a step it has moved past. Consultant writes keep `current_step`
 * on the first open step so this never adds anything.
 * Step 12 counts only once the return has been marked compliant.
 */
export function effectiveCompletedSteps(input: FilingProgressInput): number[] {
  const stored = normalizeFilingSteps(input.completedSteps);
  const paid = input.status === "paid" || input.status === "overpaid";
  if (paid && stored.includes(FILING_STEP.COMPLIANT)) return allFilingSteps();
  const steps = new Set(stored.filter((s) => s !== FILING_STEP.COMPLIANT));
  const current = Math.min(FILING_STEP_COUNT, Number(input.currentStep ?? 1) || 1);
  for (let s = 1; s < current; s++) steps.add(s);
  return [...steps].sort((a, b) => a - b);
}

export function firstOpenFilingStep(steps: number[]): number {
  for (let s = 1; s < FILING_STEP_COUNT; s++) {
    if (!steps.includes(s)) return s;
  }
  return FILING_STEP_COUNT;
}

export function filingProgressPatch(steps: number[]): {
  completedSteps: number[];
  currentStep: number;
} {
  const completedSteps = normalizeFilingSteps(steps);
  return { completedSteps, currentStep: firstOpenFilingStep(completedSteps) };
}

export function filingCompletionPercent(input: FilingProgressInput): number {
  return Math.round(
    (effectiveCompletedSteps(input).length / FILING_STEP_COUNT) * 100,
  );
}

export function consultantFilingPath(clientId: string, filingId: string): string {
  return `/clients/${clientId}/filings/${filingId}`;
}

export function filingReadinessChecks(
  input: FilingProgressInput & { taxType: string; filingId: string },
): FilingReadinessCheck[] {
  const completed = new Set(effectiveCompletedSteps(input));
  const tax = input.taxType.trim().toLowerCase();
  return FILING_STEP_KEYS.map((key, index) => {
    const step = index + 1;
    return {
      key,
      label: filingStepTitle(step),
      met: completed.has(step),
      description: STEP_DESCRIPTIONS[key],
      fixPath: `/filings/${tax}/workspace?filingId=${input.filingId}&step=${step}`,
    };
  });
}

export function completionFromChecks<T extends FilingReadinessCheck>(checks: T[]): {
  completionPercent: number;
  completion: { met: number; total: number; items: T[] };
} {
  const met = checks.filter((c) => c.met).length;
  const total = checks.length;
  return {
    completionPercent: total === 0 ? 0 : Math.round((met / total) * 100),
    completion: { met, total, items: checks },
  };
}

export function filingCompletion(
  row: FilingProgressInput & { id: string; taxType: string },
) {
  return completionFromChecks(
    filingReadinessChecks({
      taxType: row.taxType,
      filingId: row.id,
      currentStep: row.currentStep,
      completedSteps: row.completedSteps,
      status: row.status,
    }),
  );
}

/** Consultant view of completion items: step number, step key and consultant path. */
export function toEnterpriseCompletion(
  completion: {
    met: number;
    total: number;
    items: Array<{
      key: string;
      label: string;
      met: boolean;
      description?: string;
      fixPath?: string;
    }>;
  },
  clientId: string,
  filingId: string,
): { met: number; total: number; items: EnterpriseFilingReadinessCheck[] } {
  const fixPath = consultantFilingPath(clientId, filingId);
  return {
    met: completion.met,
    total: completion.total,
    items: completion.items.map((item, index) => {
      const idx = (FILING_STEP_KEYS as readonly string[]).indexOf(item.key);
      const step = (idx >= 0 ? idx : index) + 1;
      return {
        ...item,
        description: item.description ?? "",
        step,
        stepKey: item.key,
        fixPath,
      };
    }),
  };
}

export function enterpriseFilingCompletion(
  row: FilingProgressInput & { id: string; taxType: string },
  clientId: string,
) {
  const { completionPercent, completion } = filingCompletion(row);
  return {
    completionPercent,
    completion: toEnterpriseCompletion(completion, clientId, row.id),
  };
}

export function isFabricatedSubmissionReference(
  ref: string | null | undefined,
): boolean {
  const v = (ref ?? "").trim();
  return /^(WHT|VAT|PAYE|PIT|CIT)-\d{6}-/i.test(v);
}
