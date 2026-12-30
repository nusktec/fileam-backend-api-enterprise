import { prisma } from "../config/database";
import {
  FILING_STEP,
  effectiveCompletedSteps,
  filingProgressPatch,
} from "../constants/filingReadiness";
import { isFilingCompliant } from "../constants/filingStatusRules";

/**
 * `enterprise_filing_preparation_steps` only holds per-step metadata (note,
 * file, who and when). Progress itself lives in `tax_payables.completed_steps`.
 * A stored "complete" status marks a row written before that, or by another
 * module, that still has to be folded into the shared record.
 */
export const LEGACY_COMPLETE_STEP_STATUS = "complete";
export const RECORDED_STEP_STATUS = "recorded";

/**
 * Reopens steps 9-11 that were ticked without their evidence, such as a
 * payment step closed by a partial payment.
 */
async function reopenUnsupportedSteps(clientUserId: string, filingId?: string) {
  const { filingPaymentSummary, supportedFilingSteps } = await import("./filingCompliance");
  const rows = await prisma.taxPayable.findMany({
    where: {
      userId: clientUserId,
      ...(filingId ? { id: filingId } : {}),
      OR: [
        { currentStep: { gt: FILING_STEP.PROOF } },
        ...[FILING_STEP.PROOF, FILING_STEP.PAYMENT, FILING_STEP.RECEIPT].map((s) => ({
          completedSteps: { array_contains: [s] },
        })),
      ],
    },
    include: { payments: { where: { status: "completed" }, select: { amountPaid: true } } },
  });
  for (const row of rows) {
    if (isFilingCompliant(row)) continue;
    const steps = effectiveCompletedSteps(row);
    const kept = supportedFilingSteps(steps, row, { inProgress: true });
    if (kept.length === steps.length) continue;
    await prisma.taxPayable.updateMany({
      where: { id: row.id, updatedAt: row.updatedAt },
      data: filingProgressPatch(kept),
    });
    if (filingPaymentSummary(row).paymentState === "partially_paid") {
      await prisma.enterpriseFilingPreparationStep.updateMany({
        where: { filingId: row.id, stepId: FILING_STEP.PAYMENT },
        data: { status: "in_progress", completedAt: null, completedBy: null },
      });
    }
  }
}

export async function syncLegacyFilingSteps(
  clientUserId: string,
  filingId?: string,
): Promise<void> {
  await foldLegacySteps(clientUserId, filingId);
  await reopenUnsupportedSteps(clientUserId, filingId);
}

async function foldLegacySteps(clientUserId: string, filingId?: string): Promise<void> {
  const legacy = await prisma.enterpriseFilingPreparationStep.findMany({
    where: {
      clientUserId,
      status: LEGACY_COMPLETE_STEP_STATUS,
      ...(filingId ? { filingId } : {}),
    },
  });
  if (legacy.length === 0) return;

  const byFiling = new Map<string, typeof legacy>();
  for (const row of legacy) {
    const list = byFiling.get(row.filingId) ?? [];
    list.push(row);
    byFiling.set(row.filingId, list);
  }

  for (const [id, rows] of byFiling) {
    await prisma.$transaction(async (tx) => {
      const filing = await tx.taxPayable.findFirst({
        where: { id, userId: clientUserId },
      });
      if (filing && !isFilingCompliant(filing)) {
        const steps = rows
          .map((r) => r.stepId)
          .filter((s) => s >= 1 && s < FILING_STEP.COMPLIANT);
        const proof = rows.find((r) => r.stepId === FILING_STEP.PROOF)?.fileUrl;
        const receipt = rows.find((r) => r.stepId === FILING_STEP.RECEIPT)?.fileUrl;
        await tx.taxPayable.update({
          where: { id },
          data: {
            ...filingProgressPatch([...effectiveCompletedSteps(filing), ...steps]),
            ...(proof && !filing.submissionProofUrl ? { submissionProofUrl: proof } : {}),
            ...(receipt && !filing.paymentReceiptUrl ? { paymentReceiptUrl: receipt } : {}),
          },
        });
      }
      await tx.enterpriseFilingPreparationStep.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { status: RECORDED_STEP_STATUS },
      });
    });
  }
}
