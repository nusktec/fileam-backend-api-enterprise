import type { PaymentRecord, Prisma, TaxPayable } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../config/database";
import {
  FILING_STEP,
  allFilingSteps,
  effectiveCompletedSteps,
  filingProgressPatch,
  filingStepTitle,
} from "../constants/filingReadiness";
import { WORKSPACE_TIMELINE_EVENTS } from "../constants/filingWorkspace";
import { HttpReplyError } from "../utils/httpReplyError";
import { syncLegacyFilingSteps } from "./filingProgressService";

/** One set of rules for finishing a return, shared by the mobile and consultant apps. */

export type FilingWithPayments = TaxPayable & { payments: PaymentRecord[] };

export const CLIENT_PAYMENT_SOURCE = "client_filing_workflow";

export const completedPaymentsInclude = {
  payments: { where: { status: "completed" }, orderBy: { createdAt: "desc" as const } },
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export function filled(v: unknown): string | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return typeof v === "string" ? v.trim() || undefined : undefined;
}

export type FilingEvidence = {
  totalPayable: unknown;
  currency?: string;
  rrr?: string | null;
  submissionProofUrl?: string | null;
  paymentReceiptUrl?: string | null;
  receiptUrl?: string | null;
  payments: Array<Pick<PaymentRecord, "amountPaid">>;
};

/** Only a proof uploaded for step 9 counts; the return attached at submission does not. */
export function submissionProofOf(f: { submissionProofUrl?: string | null }) {
  return filled(f.submissionProofUrl);
}

export function paymentReceiptOf(f: {
  paymentReceiptUrl?: string | null;
  receiptUrl?: string | null;
}) {
  return filled(f.paymentReceiptUrl) ?? filled(f.receiptUrl);
}

export function filingPaymentSummary(f: Pick<FilingEvidence, "totalPayable" | "payments">) {
  const due = Math.max(0, round2(Number(f.totalPayable)));
  const totalPaid = round2(f.payments.reduce((s, p) => s + Number(p.amountPaid), 0));
  const balanceDue = Math.max(0, round2(due - totalPaid));
  return {
    due,
    totalPaid,
    balanceDue,
    fullyPaid: balanceDue === 0,
    paymentState:
      due === 0
        ? ("not_required" as const)
        : balanceDue === 0
          ? ("paid" as const)
          : totalPaid > 0
            ? ("partially_paid" as const)
            : ("unpaid" as const),
  };
}

/**
 * The mobile wizard takes an RRR and a receipt with no amount. With no other
 * payment on record, that pair stands for payment in full.
 */
export function hasClientPaymentEvidence(f: FilingEvidence): boolean {
  return f.payments.length === 0 && Boolean(filled(f.rrr) && paymentReceiptOf(f));
}

type StepOpts = {
  /** The caller is the mobile client, who declares payment with an RRR. */
  clientEvidence?: boolean;
  /** Progress view: the wizard takes the RRR at step 10, before the receipt at 11. */
  inProgress?: boolean;
};

/** Why a step backed by evidence cannot be completed yet, or null. */
export function filingStepBlocker(
  step: number,
  f: FilingEvidence,
  opts: StepOpts = {},
): string | null {
  const pay = filingPaymentSummary(f);
  const money = (n: number) => `${f.currency ?? "NGN"} ${n}`;
  if (step === FILING_STEP.PROOF && !submissionProofOf(f)) {
    return "upload proof of submission";
  }
  if (pay.due === 0) return null;
  if (step === FILING_STEP.PAYMENT) {
    const evidenced =
      (opts.inProgress && f.payments.length === 0 && Boolean(filled(f.rrr))) ||
      (opts.clientEvidence && hasClientPaymentEvidence(f));
    if (!pay.fullyPaid && !evidenced) {
      if (pay.totalPaid > 0) {
        return `pay the remaining ${money(pay.balanceDue)} (${money(pay.totalPaid)} of ${money(pay.due)} paid)`;
      }
      return opts.clientEvidence && !filled(f.rrr)
        ? "provide the payment reference (rrr)"
        : `record payment of ${money(pay.due)}`;
    }
  }
  if (step === FILING_STEP.RECEIPT && !paymentReceiptOf(f)) {
    return "upload the payment receipt";
  }
  return null;
}

export function assertFilingStepsAllowed(
  steps: number[],
  f: FilingEvidence,
  opts: StepOpts = {},
) {
  const blocked = steps
    .map((step) => ({ step, reason: filingStepBlocker(step, f, opts) }))
    .filter((b): b is { step: number; reason: string } => b.reason != null);
  if (blocked.length === 0) return;
  const { totalPaid, balanceDue } = filingPaymentSummary(f);
  throw new HttpReplyError(
    422,
    `Cannot complete ${blocked.map((b) => `step ${b.step} (${filingStepTitle(b.step)}): ${b.reason}`).join("; ")}.`,
    { missingSteps: blocked.map((b) => b.step), totalPaid, balanceDue },
    "FILING_STEP_BLOCKED",
  );
}

/** Drops steps 9-11 that lack their evidence and step 12, which only completion sets. */
export function supportedFilingSteps(steps: number[], f: FilingEvidence, opts: StepOpts = {}): number[] {
  return steps.filter(
    (s) => s < FILING_STEP.COMPLIANT && filingStepBlocker(s, f, opts) == null,
  );
}

/** Throws unless steps 1-11, proof of submission and full payment are in place. */
export function assertFilingReady(
  steps: number[],
  f: FilingEvidence,
  opts: { clientEvidence?: boolean } = {},
) {
  const pay = filingPaymentSummary(f);
  const done = new Set(supportedFilingSteps(steps, f));
  if (pay.due === 0) {
    done.add(FILING_STEP.PAYMENT);
    done.add(FILING_STEP.RECEIPT);
  }
  const missing = allFilingSteps().filter((s) => s < FILING_STEP.COMPLIANT && !done.has(s));
  if (missing.length === 0) return pay;

  const reasons = [
    `complete steps 1-11 first (missing: ${missing.map((s) => `${s} ${filingStepTitle(s)}`).join(", ")})`,
  ];
  for (const s of missing) {
    const blocker = filingStepBlocker(s, f, opts);
    if (blocker) reasons.push(blocker);
  }
  throw new HttpReplyError(
    422,
    `Cannot mark this return compliant: ${reasons.join("; ")}.`,
    {
      missingSteps: missing,
      proofMissing: !submissionProofOf(f),
      rrrMissing: pay.due > 0 && !filled(f.rrr) && f.payments.length === 0,
      receiptMissing: pay.due > 0 && !paymentReceiptOf(f),
      totalPayable: pay.due,
      totalPaid: pay.totalPaid,
      balanceDue: pay.balanceDue,
    },
    "FILING_NOT_READY",
  );
}

export function compliantFilingPatch(f: TaxPayable, totalPaid: number) {
  return {
    status: totalPaid > Math.max(0, Number(f.totalPayable)) ? "overpaid" : "paid",
    paymentStatus: "paid",
    submittedAt: f.submittedAt ?? new Date(),
    currentStep: FILING_STEP.COMPLIANT,
    completedSteps: allFilingSteps(),
  };
}

/** Runs a write with the filing row locked so concurrent steps are not lost. */
export async function withLockedFiling<T>(
  userId: string,
  filingId: string,
  fn: (tx: Prisma.TransactionClient, filing: FilingWithPayments) => Promise<T>,
): Promise<T> {
  await syncLegacyFilingSteps(userId, filingId);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM tax_payables WHERE id = ${filingId} AND user_id = ${userId} FOR UPDATE`;
    const filing = await tx.taxPayable.findFirst({
      where: { id: filingId, userId },
      include: completedPaymentsInclude,
    });
    if (!filing) throw new HttpReplyError(404, "Filing not found", null, "NOT_FOUND");
    return fn(tx, filing);
  });
}

export async function recordClientFilingPayment(
  tx: Prisma.TransactionClient,
  f: TaxPayable,
  amount: number,
  reference: string,
) {
  const record = await tx.paymentRecord.create({
    data: {
      taxPayableId: f.id,
      userId: f.userId,
      amountPaid: new Decimal(amount),
      currency: f.currency,
      externalReference: reference,
      method: "bank_transfer",
      status: "completed",
      paidAt: new Date(),
      metadata: { source: CLIENT_PAYMENT_SOURCE, recordedBy: f.userId },
    },
  });
  await tx.filingTimelineEvent.create({
    data: {
      taxPayableId: f.id,
      event: WORKSPACE_TIMELINE_EVENTS.PAYMENT_RECORDED,
      description: `Payment of ${f.currency} ${amount} recorded (${reference}).`,
      eventDate: new Date(),
    },
  });
  return record;
}

/** Sets step 10 from what has been paid so far. */
export function paymentProgressPatch(
  f: TaxPayable,
  extraSteps: number[],
  fullyPaid: boolean,
) {
  const steps = [...effectiveCompletedSteps(f), ...extraSteps].filter(
    (s) => s !== FILING_STEP.PAYMENT,
  );
  return filingProgressPatch(fullyPaid ? [...steps, FILING_STEP.PAYMENT] : steps);
}
